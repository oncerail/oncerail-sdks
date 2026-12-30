import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, TOOLS } from "../src/index.js";

function mockFetch(handler) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init.method, headers: init.headers, body });
    const out = handler({ url, method: init.method, body });
    return new Response(JSON.stringify(out.body ?? {}), { status: out.status ?? 200, headers: { "content-type": "application/json" } });
  };
  return { fetch, calls };
}

test("initialize and tools/list expose the manifest tools including claim_action", async () => {
  const s = createServer({ apiKey: "k", fetch: async () => new Response("{}") });
  const init = await s.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  assert.equal(init.result.protocolVersion, "2025-03-26");
  assert.equal(init.result.serverInfo.name, "oncerail");
  const list = await s.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.deepEqual(list.result.tools.map((t) => t.name), ["create_sandbox_workspace", "check_action", "wait_for_approval", "claim_action", "commit_action", "rollback_action", "get_action_receipt", "list_reconciliation", "reconcile_action"]);
  assert.deepEqual(TOOLS.find((t) => t.name === "check_action").inputSchema.required, ["idempotency_key", "agent_id", "action_type", "target_ref", "summary"]);
  assert.equal(await s.handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
});

test("tools/call maps to the live HTTP endpoints with bearer auth", async () => {
  const m = mockFetch(({ url }) => ({ body: url.endsWith("/check") ? { status: "proceed", action_id: "act_1", commit_token: "oct_1", payload_hash: "h1" } : { action_id: "act_1", status: "committed" } }));
  const s = createServer({ apiKey: "agent", fetch: m.fetch });
  const check = await s.handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "check_action", arguments: { idempotency_key: "k1", agent_id: "a", action_type: "stripe.refund", target_ref: "ch_1", summary: "Refund $25.00", metadata: { amount: 25, recipient_count: 1 }, extra: "drop" } } });
  assert.equal(check.result.isError, false);
  assert.equal(check.result.structuredContent.status, "proceed");
  await s.handle({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "commit_action", arguments: { action_id: "act_1", commit_token: "oct_1", payload_hash: "h1", outcome: "succeeded", provider_receipt_id: "re_1" } } });
  await s.handle({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "rollback_action", arguments: { action_id: "act_1", reversal_proof: "rb", rollback_token: "ort_1" } } });
  await s.handle({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "get_action_receipt", arguments: { action_id: "act_1" } } });
  assert.deepEqual(m.calls.map((c) => [c.method, c.url]), [
    ["POST", "https://oncerail.com/v1/actions/check"],
    ["POST", "https://oncerail.com/v1/actions/act_1/commit"],
    ["POST", "https://oncerail.com/v1/actions/act_1/rollback"],
    ["GET", "https://oncerail.com/v1/actions/act_1"],
  ]);
  assert.equal(m.calls[0].headers.authorization, "Bearer agent");
  assert.equal(m.calls[0].body.extra, undefined);
  assert.deepEqual(m.calls[1].body, { commit_token: "oct_1", payload_hash: "h1", outcome: "succeeded", provider_receipt_id: "re_1" });
});

test("API errors are returned as isError tool results", async () => {
  const m = mockFetch(() => ({ status: 409, body: { error: "payload_hash_mismatch", message: "payload_hash does not match the locked action." } }));
  const s = createServer({ apiKey: "agent", fetch: m.fetch });
  const res = await s.handle({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "commit_action", arguments: { action_id: "act_1", commit_token: "oct", payload_hash: "bad", outcome: "succeeded", provider_receipt_id: "re" } } });
  assert.equal(res.result.isError, true);
  assert.equal(res.result.structuredContent.error, "payload_hash_mismatch");
});

test("wait_for_approval polls until the action leaves awaiting_approval", async () => {
  let n = 0;
  const m = mockFetch(() => { n++; return { body: { action_id: "act_9", status: n < 2 ? "awaiting_approval" : "locked" } }; });
  const s = createServer({ apiKey: "agent", fetch: m.fetch });
  const res = await s.handle({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "wait_for_approval", arguments: { action_id: "act_9", timeout_ms: 5000 } } });
  assert.equal(res.result.structuredContent.approval_state, "approved");
  assert.ok(n >= 2);
});

test("missing API key is a tool error, unknown method is -32601", async () => {
  const prev = process.env.ONCERAIL_API_KEY;
  delete process.env.ONCERAIL_API_KEY;
  const s = createServer({ fetch: async () => new Response("{}") });
  const res = await s.handle({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "get_action_receipt", arguments: { action_id: "a" } } });
  assert.equal(res.result.isError, true);
  const nf = await s.handle({ jsonrpc: "2.0", id: 10, method: "nope" });
  assert.equal(nf.error.code, -32601);
  if (prev !== undefined) process.env.ONCERAIL_API_KEY = prev;
});

test("stdio transport answers newline-delimited JSON-RPC", async () => {
  const child = spawn(process.execPath, [new URL("../src/index.js", import.meta.url).pathname], { stdio: ["pipe", "pipe", "inherit"] });
  const lines = [];
  let buf = "";
  child.stdout.on("data", (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf("\n")) >= 0) { lines.push(buf.slice(0, i)); buf = buf.slice(i + 1); }
  });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }) + "\n");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
  const deadline = Date.now() + 5000;
  while (lines.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  child.kill();
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).result.protocolVersion, "2025-06-18");
  assert.equal(JSON.parse(lines[1]).result.tools.length, 9);
});

test("claim_action posts to /v1/actions/{id}/claim", async () => {
  const m = mockFetch(() => ({ body: { action_id: "act/9", status: "proceed", commit_token: "oct_claimed", payload_hash: "h9", expires_at: null } }));
  const s = createServer({ apiKey: "agent", fetch: m.fetch });
  const res = await s.handle({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "claim_action", arguments: { action_id: "act/9" } } });
  assert.equal(res.result.isError, false);
  assert.equal(res.result.structuredContent.status, "proceed");
  assert.equal(res.result.structuredContent.commit_token, "oct_claimed");
  assert.equal(res.result.structuredContent.payload_hash, "h9");
  assert.deepEqual(m.calls.map((c) => [c.method, c.url]), [["GET", "https://oncerail.com/v1/actions/act%2F9"], ["POST", "https://oncerail.com/v1/actions/act%2F9/claim"]]);
  assert.equal(m.calls[0].headers.authorization, "Bearer agent");
  assert.equal(m.calls[1].headers.authorization, "Bearer agent");
  assert.deepEqual(m.calls[1].body, { payload_hash: "h9" });

  const withActor = mockFetch(() => ({ body: { action_id: "act_9", status: "proceed", commit_token: "oct_claimed", payload_hash: "h9" } }));
  const s2 = createServer({ apiKey: "agent", fetch: withActor.fetch });
  await s2.handle({ jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "claim_action", arguments: { action_id: "act_9", actor: "billing-agent" } } });
  assert.deepEqual(withActor.calls[1].body, { payload_hash: "h9", actor: "billing-agent" });
});

test("claim_action returns a 409 conflict as an isError tool result", async () => {
  const m = mockFetch(({ method }) => method === "GET" ? { body: { action_id: "act_9", payload_hash: "h9" } } : { status: 409, body: { error: "conflict", message: "commit token already claimed" } });
  const s = createServer({ apiKey: "agent", fetch: m.fetch });
  const res = await s.handle({ jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "claim_action", arguments: { action_id: "act_9" } } });
  assert.equal(res.result.isError, true);
  assert.equal(res.result.structuredContent.error, "conflict");
  assert.equal(m.calls[1].url, "https://oncerail.com/v1/actions/act_9/claim");
});

test("wait_for_approval treats live status approved as approved", async () => {
  const m = mockFetch(() => ({ body: { action_id: "act_9", status: "approved", policy_decision: "awaiting_approval" } }));
  const s = createServer({ apiKey: "agent", fetch: m.fetch });
  const res = await s.handle({ jsonrpc: "2.0", id: 14, method: "tools/call", params: { name: "wait_for_approval", arguments: { action_id: "act_9", timeout_ms: 1000 } } });
  assert.equal(res.result.structuredContent.approval_state, "approved");
  assert.equal(res.result.structuredContent.status, "approved");
});

test("base URL must be https unless it points at loopback", () => {
  const fetch = async () => new Response("{}");
  for (const bad of ["http://example.com", "http://oncerail.com", "http://localhost.evil.com", "ftp://localhost", "not a url"]) {
    assert.throws(() => createServer({ apiKey: "k", fetch, baseUrl: bad }), /base URL/, bad);
  }
  for (const ok of ["https://oncerail.com", "http://localhost:3000", "http://127.0.0.1:8080", "http://[::1]:3000"]) {
    assert.doesNotThrow(() => createServer({ apiKey: "k", fetch, baseUrl: ok }), ok);
  }
  assert.doesNotThrow(() => createServer({ apiKey: "k", fetch }));
});

test("check_action accepts optional mode enforce|shadow and forwards it", async () => {
  const schema = TOOLS.find((t) => t.name === "check_action").inputSchema;
  assert.deepEqual(schema.properties.mode.enum, ["enforce", "shadow"]);
  assert.equal(schema.required.includes("mode"), false);
  const m = mockFetch(() => ({ body: { status: "shadow_allowed", shadow: true, action_id: "act_1", payload_hash: "h1" } }));
  const s = createServer({ apiKey: "agent", fetch: m.fetch });
  const base = { idempotency_key: "k1", agent_id: "a", action_type: "crm.update", target_ref: "c_1", summary: "Update" };
  const shadow = await s.handle({ jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "check_action", arguments: { ...base, mode: "shadow" } } });
  assert.equal(shadow.result.isError, false);
  assert.equal(shadow.result.structuredContent.status, "shadow_allowed");
  assert.equal(m.calls[0].body.mode, "shadow");
  await s.handle({ jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "check_action", arguments: base } });
  assert.equal("mode" in m.calls[1].body, false);
  const bad = await s.handle({ jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "check_action", arguments: { ...base, mode: "audit" } } });
  assert.equal(bad.result.isError, true);
  assert.equal(m.calls.length, 2);
});

test("stdio initialize and tools/list succeed with no OnceRail keys in the environment", async () => {
  const env = { ...process.env };
  delete env.ONCERAIL_API_KEY;
  delete env.ONCERAIL_APPROVER_KEY;
  delete env.ONCERAIL_BASE_URL;
  const child = spawn(process.execPath, [new URL("../src/index.js", import.meta.url).pathname], { stdio: ["pipe", "pipe", "inherit"], env });
  const lines = [];
  let buf = "";
  child.stdout.on("data", (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf("\n")) >= 0) { lines.push(buf.slice(0, i)); buf = buf.slice(i + 1); }
  });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "inspector", version: "1" } } }) + "\n");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
  const deadline = Date.now() + 5000;
  while (lines.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  child.stdin.end();
  const exited = await new Promise((resolve) => { const t = setTimeout(() => { child.kill(); resolve(null); }, 3000); child.on("exit", (code) => { clearTimeout(t); resolve(code); }); });
  assert.equal(exited, 0);
  assert.equal(lines.length, 2);
  const init = JSON.parse(lines[0]);
  assert.equal(init.result.serverInfo.name, "oncerail");
  const tools = JSON.parse(lines[1]).result.tools;
  assert.equal(tools.length, 9);
  for (const t of tools) {
    assert.equal(typeof t.description, "string");
    assert.ok(t.description.length > 40, t.name);
    assert.equal(t.inputSchema.type, "object");
  }
});

test("create_sandbox_workspace mints a workspace without sending an Authorization header", async () => {
  const prev = process.env.ONCERAIL_API_KEY;
  delete process.env.ONCERAIL_API_KEY;
  const m = mockFetch(() => ({ status: 201, body: { workspace_id: "ws_1", agent_key: "ak_1", approver_key: "pk_1" } }));
  const s = createServer({ fetch: m.fetch });
  const res = await s.handle({ jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "create_sandbox_workspace", arguments: {} } });
  assert.equal(res.result.isError, false);
  assert.equal(res.result.structuredContent.workspace_id, "ws_1");
  assert.deepEqual(m.calls.map((c) => [c.method, c.url]), [["POST", "https://oncerail.com/v1/sandbox/session"]]);
  assert.equal(m.calls[0].headers.authorization, undefined);
  if (prev !== undefined) process.env.ONCERAIL_API_KEY = prev;
});

test("claim_action forwards an explicit payload_hash without loading the action", async () => {
  const m = mockFetch(() => ({ status: 409, body: { error: "payload_hash_mismatch" } }));
  const s = createServer({ apiKey: "agent", fetch: m.fetch });
  const res = await s.handle({ jsonrpc: "2.0", id: 30, method: "tools/call", params: { name: "claim_action", arguments: { action_id: "act_9", payload_hash: "wrong" } } });
  assert.equal(res.result.isError, true);
  assert.deepEqual(m.calls.map((c) => [c.method, c.url]), [["POST", "https://oncerail.com/v1/actions/act_9/claim"]]);
  assert.deepEqual(m.calls[0].body, { payload_hash: "wrong" });
});

test("claim_action does not claim when the stored action or its hash cannot be loaded", async () => {
  for (const out of [{ status: 404, body: { error: "not_found" } }, { body: { action_id: "act_9" } }]) {
    const m = mockFetch(() => out);
    const s = createServer({ apiKey: "agent", fetch: m.fetch });
    const res = await s.handle({ jsonrpc: "2.0", id: 31, method: "tools/call", params: { name: "claim_action", arguments: { action_id: "act_9" } } });
    assert.equal(res.result.isError, true);
    assert.deepEqual(m.calls.map((c) => c.method), ["GET"]);
  }
});
