
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "../src/index.js";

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

test("tools/list includes reconciliation tools and claim_ttl_seconds", async () => {
  const s = createServer({ apiKey: "k", fetch: async () => new Response("{}") });
  const list = await s.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const names = list.result.tools.map((t) => t.name);
  assert.ok(names.includes("list_reconciliation"));
  assert.ok(names.includes("reconcile_action"));
  const claim = list.result.tools.find((t) => t.name === "claim_action");
  assert.equal(claim.inputSchema.properties.claim_ttl_seconds.type, "integer");
  const reconcile = list.result.tools.find((t) => t.name === "reconcile_action");
  assert.match(reconcile.description, /ONCERAIL_APPROVER_KEY/);
  assert.deepEqual(reconcile.inputSchema.properties.resolution.enum, [
    "reconciled_succeeded",
    "reconciled_failed",
    "reconciled_rolled_back",
  ]);
});

test("claim_action forwards optional claim_ttl_seconds", async () => {
  const m = mockFetch(() => ({ body: { action_id: "act_9", status: "proceed", commit_token: "oct_claimed", payload_hash: "h9" } }));
  const s = createServer({ apiKey: "agent", fetch: m.fetch });
  await s.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "claim_action", arguments: { action_id: "act_9", claim_ttl_seconds: 45 } } });
  assert.equal(m.calls[1].url, "https://oncerail.com/v1/actions/act_9/claim");
  assert.deepEqual(m.calls[1].body, { payload_hash: "h9", claim_ttl_seconds: 45 });
  assert.equal(m.calls[0].headers.authorization, "Bearer agent");
});

test("list_reconciliation and reconcile_action use ONCERAIL_APPROVER_KEY", async () => {
  const m = mockFetch(({ url }) => ({
    body: url.endsWith("/reconciliation")
      ? { actions: [{ action_id: "act_r", status: "needs_reconciliation" }] }
      : { action_id: "act_r", status: "committed", reconciliation_resolution: "reconciled_succeeded" },
  }));
  const s = createServer({ apiKey: "agent", approverKey: "approver", fetch: m.fetch });
  const listed = await s.handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_reconciliation", arguments: {} } });
  assert.equal(listed.result.isError, false);
  assert.equal(listed.result.structuredContent.actions[0].status, "needs_reconciliation");
  const resolved = await s.handle({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "reconcile_action",
      arguments: {
        action_id: "act/r",
        owner: "finance",
        provider_evidence: "re_123",
        resolution: "reconciled_succeeded",
        provider_receipt_id: "re_123",
        notes: "matched",
      },
    },
  });
  assert.equal(resolved.result.isError, false);
  assert.deepEqual(m.calls.map((c) => [c.method, c.url, c.headers.authorization]), [
    ["GET", "https://oncerail.com/v1/reconciliation", "Bearer approver"],
    ["POST", "https://oncerail.com/v1/actions/act%2Fr/reconcile", "Bearer approver"],
  ]);
  assert.deepEqual(m.calls[1].body, {
    owner: "finance",
    provider_evidence: "re_123",
    resolution: "reconciled_succeeded",
    provider_receipt_id: "re_123",
    notes: "matched",
  });
});

test("reconciliation tools return a clean error when the approver key is missing", async () => {
  const m = mockFetch(() => ({ body: {} }));
  const s = createServer({ apiKey: "agent", approverKey: "", fetch: m.fetch });
  const listed = await s.handle({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "list_reconciliation", arguments: {} } });
  const resolved = await s.handle({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "reconcile_action", arguments: { action_id: "act_r", resolution: "reconciled_failed" } } });
  assert.equal(listed.result.isError, true);
  assert.match(listed.result.content[0].text, /ONCERAIL_APPROVER_KEY is not set/);
  assert.equal(resolved.result.isError, true);
  assert.match(resolved.result.content[0].text, /ONCERAIL_APPROVER_KEY is not set/);
  assert.equal(m.calls.length, 0);
});
