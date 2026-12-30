#!/usr/bin/env node
/**
 * @oncerail/mcp-server — stdio MCP server that maps the OnceRail MCP tools
 * (https://oncerail.com/.well-known/mcp.json) onto the live HTTPS API.
 *
 * Zero runtime dependencies. MCP messages are newline-delimited JSON-RPC 2.0 on stdin/stdout.
 *
 * Environment:
 *   ONCERAIL_API_KEY        workspace agent key (required for tool calls)
 *   ONCERAIL_APPROVER_KEY   workspace approver key (required for list_reconciliation and reconcile_action)
 *   ONCERAIL_BASE_URL       defaults to https://oncerail.com
 */
import readline from "node:readline";
import { pathToFileURL } from "node:url";

export const SERVER_NAME = "oncerail";
export const SERVER_VERSION = "0.1.2";
export const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];

export const TOOLS = [
  {
    name: "create_sandbox_workspace",
    description: "Mint a fresh sandbox workspace with no API key. Returns workspace_id, agent_key, approver_key, and the next step: check_action, claim_action, provider call, then commit_action. Rate-limited like POST /v1/sandbox/session. The stdio server keeps using ONCERAIL_API_KEY and ONCERAIL_APPROVER_KEY from its environment, so configure the returned keys in the MCP client to use the new workspace.",
    inputSchema: {
      type: "object",
      properties: {},
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "check_action",
    description: "Lock an agent side effect before executing it. Returns proceed, duplicate, awaiting_approval, or denied. Pass mode: shadow to record the policy decision without blocking (shadow checks report shadow_allowed). amount and recipient_count in metadata decide whether an action can be auto-approved. Requires ONCERAIL_API_KEY.",
    inputSchema: {
      type: "object",
      required: ["idempotency_key", "agent_id", "action_type", "target_ref", "summary"],
      properties: {
        idempotency_key: { type: "string" },
        agent_id: { type: "string" },
        action_type: { type: "string" },
        target_ref: { type: "string" },
        summary: { type: "string" },
        payload_hash: { type: "string" },
        payload: {},
        metadata: { type: "object" },
        mode: { type: "string", enum: ["enforce", "shadow"], description: "Optional. shadow records what policy would decide without blocking the side effect." },
      },
    },
  },
  {
    name: "wait_for_approval",
    description: "Poll an action until it leaves awaiting_approval (a human decision is recorded or the approval expires) or timeout_ms elapses (default 30000, capped at 120000). Returns the current action state, approval_state, and receipt. Approvals are bound to the canonical payload_hash. Requires ONCERAIL_API_KEY.",
    inputSchema: {
      type: "object",
      required: ["action_id"],
      properties: {
        action_id: { type: "string" },
        timeout_ms: { type: "integer", minimum: 0, maximum: 120000, default: 30000, description: "Optional. How long to keep polling, in milliseconds. Default 30000, capped at 120000." },
      },
    },
  },
  {
    name: "claim_action",
    description: "Claim the single-use commit_token for a locked action. Auto-approved actions can be claimed immediately. After human approval, poll wait_for_approval or get_action_receipt until status is approved, then claim once. A second claim returns a conflict. Optional payload_hash from check. When omitted, the server loads the stored payload_hash for the action. A mismatch returns 409 payload_hash_mismatch. Optional claim_ttl_seconds (integer 1 to 86400, default 300) sets how long the claim stays open before an uncommitted action moves to needs_reconciliation. Requires ONCERAIL_API_KEY.",
    inputSchema: {
      type: "object",
      required: ["action_id"],
      properties: {
        action_id: { type: "string" },
        payload_hash: { type: "string", description: "Optional. payload_hash returned by check_action. When omitted, the server loads the stored payload_hash for the action." },
        actor: { type: "string" },
        claim_ttl_seconds: { type: "integer", minimum: 1, maximum: 86400, description: "Optional. Seconds until a claimed action that is never committed moves to needs_reconciliation. Default 300." },
      },
    },
  },
  {
    name: "commit_action",
    description: "Commit a locked action with the provider receipt after the side effect succeeds or fails. Requires the single-use commit_token and the canonical payload_hash from check. Returns the rollback_token used by rollback_action. Requires ONCERAIL_API_KEY.",
    inputSchema: {
      type: "object",
      required: ["action_id", "commit_token", "payload_hash", "outcome", "provider_receipt_id"],
      properties: {
        action_id: { type: "string" },
        commit_token: { type: "string" },
        payload_hash: { type: "string", description: "Canonical payload_hash from check. Required by the live commit endpoint." },
        outcome: { type: "string", enum: ["succeeded", "failed"] },
        provider_receipt_id: { type: "string" },
        rollback_url: { type: "string" },
        rollback_payload: {},
      },
    },
  },
  {
    name: "rollback_action",
    description: "Record reversal proof and mark a committed action as rolled_back. Requires the rollback_token returned by commit_action. Requires ONCERAIL_API_KEY.",
    inputSchema: {
      type: "object",
      required: ["action_id", "reversal_proof", "rollback_token"],
      properties: {
        action_id: { type: "string" },
        reversal_proof: { type: "string" },
        rollback_token: { type: "string" },
        actor: { type: "string" },
      },
    },
  },
  {
    name: "get_action_receipt",
    description: "Return one action by action_id: its current status, provider receipt, receipt_url, and tamper-evident hash-chained audit events. Use it to poll for approval or to show the receipt after commit. Requires ONCERAIL_API_KEY.",
    inputSchema: {
      type: "object",
      required: ["action_id"],
      properties: { action_id: { type: "string" } },
    },
  },
  {
    name: "list_reconciliation",
    description: "List the workspace actions in needs_reconciliation (claimed actions that were never committed before the claim expired). Requires ONCERAIL_APPROVER_KEY. Agent keys receive HTTP 403.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "reconcile_action",
    description: "Resolve a needs_reconciliation action after checking the provider outcome. Requires ONCERAIL_APPROVER_KEY. resolution must be reconciled_succeeded, reconciled_failed, or reconciled_rolled_back; owner and provider_evidence record who resolved it and what the provider showed.",
    inputSchema: {
      type: "object",
      required: ["action_id", "resolution", "owner", "provider_evidence"],
      properties: {
        action_id: { type: "string" },
        owner: { type: "string" },
        provider_evidence: { type: "string" },
        resolution: { type: "string", enum: ["reconciled_succeeded", "reconciled_failed", "reconciled_rolled_back"] },
        provider_receipt_id: { type: "string" },
        notes: { type: "string" },
      },
    },
  },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k];
  return out;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * Require https:// for the API base URL. Plain http:// is allowed only for local
 * development against localhost, 127.0.0.1 or [::1], so the API key is never sent
 * in cleartext to a remote host.
 */
export function assertSecureBaseUrl(baseUrl) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error(`OnceRail MCP: base URL must be an absolute URL (https://...), got ${JSON.stringify(baseUrl)}.`);
  }
  if (url.protocol === "https:") return baseUrl;
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) return baseUrl;
  throw new Error(
    `OnceRail MCP: insecure base URL ${JSON.stringify(baseUrl)}. Use https:// so the API key is not sent in cleartext (http:// is allowed only for localhost, 127.0.0.1 or [::1]).`,
  );
}

export function createServer(options = {}) {
  const apiKey = options.apiKey ?? process.env.ONCERAIL_API_KEY;
  const approverKey = options.approverKey ?? process.env.ONCERAIL_APPROVER_KEY;
  const baseUrl = assertSecureBaseUrl(options.baseUrl ?? process.env.ONCERAIL_BASE_URL ?? "https://oncerail.com").replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? globalThis.fetch;

  async function api(method, path, body, key) {
    const authKey = key ?? apiKey;
    if (!authKey) throw new Error("ONCERAIL_API_KEY is not set. Use the workspace agent key from https://oncerail.com.");
    const headers = {
      accept: "application/json",
      authorization: `Bearer ${authKey}`,
      "user-agent": `oncerail-mcp-server/${SERVER_VERSION}`,
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await fetchImpl(baseUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { message: text }; }
    return { ok: res.ok, status: res.status, data };
  }

  function toolResult(r) {
    return {
      content: [{ type: "text", text: JSON.stringify(r.data, null, 2) }],
      isError: !r.ok,
      structuredContent: r.data && typeof r.data === "object" ? r.data : undefined,
    };
  }

  async function createSandboxWorkspace() {
    const res = await fetchImpl(baseUrl + "/v1/sandbox/session", {
      method: "POST",
      headers: { accept: "application/json", "user-agent": `oncerail-mcp-server/${SERVER_VERSION}` },
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { message: text }; }
    return toolResult({ ok: res.ok, status: res.status, data });
  }

  async function callTool(name, args = {}) {
    switch (name) {
      case "create_sandbox_workspace":
        return createSandboxWorkspace();
      case "check_action": {
        if (args.mode !== undefined && args.mode !== "enforce" && args.mode !== "shadow") {
          return toolResult({ ok: false, status: 400, data: { error: "invalid_mode", message: 'mode must be "enforce" or "shadow".' } });
        }
        return toolResult(await api("POST", "/v1/actions/check", pick(args, ["idempotency_key", "agent_id", "action_type", "target_ref", "summary", "payload_hash", "payload", "metadata", "workspace_id", "mode"])));
      }
      case "claim_action": {
        const id = encodeURIComponent(String(args.action_id ?? ""));
        let payloadHash = args.payload_hash;
        if (payloadHash === undefined) {
          const action = await api("GET", "/v1/actions/" + id);
          if (!action.ok) return toolResult(action);
          payloadHash = typeof action.data?.payload_hash === "string" ? action.data.payload_hash : undefined;
          if (!payloadHash) throw new Error("OnceRail MCP claim_action: the stored action did not include a payload_hash.");
        }
        const body = { payload_hash: payloadHash, ...pick(args, ["actor", "claim_ttl_seconds"]) };
        return toolResult(await api("POST", `/v1/actions/${id}/claim`, Object.keys(body).length ? body : undefined));
      }
      case "commit_action": {
        const id = encodeURIComponent(String(args.action_id ?? ""));
        return toolResult(await api("POST", `/v1/actions/${id}/commit`, pick(args, ["commit_token", "payload_hash", "outcome", "provider_receipt_id", "rollback_url", "rollback_payload"])));
      }
      case "rollback_action": {
        const id = encodeURIComponent(String(args.action_id ?? ""));
        return toolResult(await api("POST", `/v1/actions/${id}/rollback`, pick(args, ["reversal_proof", "provider_receipt_id", "rollback_token", "actor"])));
      }
      case "get_action_receipt": {
        const id = encodeURIComponent(String(args.action_id ?? ""));
        return toolResult(await api("GET", `/v1/actions/${id}`));
      }
      case "list_reconciliation": {
        if (!approverKey) {
          return {
            content: [{ type: "text", text: "ONCERAIL_APPROVER_KEY is not set. list_reconciliation requires the workspace approver key." }],
            isError: true,
          };
        }
        return toolResult(await api("GET", "/v1/reconciliation", undefined, approverKey));
      }
      case "reconcile_action": {
        if (!approverKey) {
          return {
            content: [{ type: "text", text: "ONCERAIL_APPROVER_KEY is not set. reconcile_action requires the workspace approver key." }],
            isError: true,
          };
        }
        const id = encodeURIComponent(String(args.action_id ?? ""));
        return toolResult(await api(
          "POST",
          `/v1/actions/${id}/reconcile`,
          pick(args, ["owner", "provider_evidence", "resolution", "provider_receipt_id", "notes"]),
          approverKey,
        ));
      }
      case "wait_for_approval": {
        const id = encodeURIComponent(String(args.action_id ?? ""));
        const timeout = Number.isFinite(args.timeout_ms) ? Math.max(0, Math.min(args.timeout_ms, 120000)) : 30000;
        const deadline = Date.now() + timeout;
        for (;;) {
          const r = await api("GET", `/v1/actions/${id}`);
          if (!r.ok) return toolResult(r);
          const status = r.data?.status;
          if (status !== "awaiting_approval") {
            // Live status after approval is "approved". Older approvals reported "locked".
            const approved = status === "approved" || status === "locked";
            return toolResult({ ...r, data: { ...r.data, approval_state: approved ? "approved" : status } });
          }
          if (Date.now() >= deadline) {
            return toolResult({ ...r, data: { ...r.data, approval_state: "awaiting_approval", timed_out: true } });
          }
          await sleep(Math.min(2000, Math.max(50, deadline - Date.now())));
        }
      }
      default:
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
    }
  }

  /** Handle one JSON-RPC message. Returns a response object, or null for notifications. */
  async function handle(msg) {
    if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return msg && msg.id !== undefined ? { jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "Invalid Request" } } : null;
    }
    const isNotification = msg.id === undefined || msg.id === null;
    const reply = (result) => (isNotification ? null : { jsonrpc: "2.0", id: msg.id, result });
    switch (msg.method) {
      case "initialize": {
        const requested = msg.params?.protocolVersion;
        return reply({
          protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, title: "OnceRail", version: SERVER_VERSION },
          instructions: "OnceRail action ledger. Call check_action before a side effect, execute only on proceed, then commit_action with the provider receipt. If check returns awaiting_approval, poll get_action_receipt until status is approved, then claim_action once before calling the provider. Do not execute on duplicate, awaiting_approval, or denied.",
        });
      }
      case "notifications/initialized":
      case "notifications/cancelled":
        return null;
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools: TOOLS });
      case "tools/call": {
        try {
          return reply(await callTool(msg.params?.name, msg.params?.arguments ?? {}));
        } catch (err) {
          return reply({ content: [{ type: "text", text: String(err?.message ?? err) }], isError: true });
        }
      }
      default:
        return isNotification ? null : { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
    }
  }

  return { handle, callTool };
}

export function serveStdio(server = createServer()) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n");
      return;
    }
    const messages = Array.isArray(msg) ? msg : [msg];
    for (const m of messages) {
      const res = await server.handle(m);
      if (res) process.stdout.write(JSON.stringify(res) + "\n");
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  serveStdio();
}
