
import { test } from "node:test";
import assert from "node:assert/strict";
import { OnceRail } from "../dist/index.js";

function mockFetch(handler) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init.method, headers: init.headers, body });
    const out = handler({ url, method: init.method, headers: init.headers, body });
    return new Response(JSON.stringify(out.body ?? {}), {
      status: out.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetch, calls };
}

test("claim sends claim_ttl_seconds only when claimTtlSeconds is set", async () => {
  const m = mockFetch(() => ({
    body: {
      action_id: "act_1",
      status: "proceed",
      commit_token: "oct_1",
      payload_hash: "h1",
      expires_at: null,
      claim_expires_at: "2026-12-27T12:06:06.929Z",
      receipt_url: "https://oncerail.com/receipts/tok",
    },
  }));
  const client = new OnceRail({ apiKey: "agent", fetch: m.fetch });
  const plain = await client.claim("act/1", { payloadHash: "h1" });
  assert.equal(plain.claim_expires_at, "2026-12-27T12:06:06.929Z");
  assert.equal(plain.receiptUrl, "https://oncerail.com/receipts/tok");
  await client.claim("act/1", { payloadHash: "h1", claimTtlSeconds: 30 });
  assert.deepEqual(m.calls.map((c) => [c.method, c.url, c.body]), [
    ["POST", "https://oncerail.com/v1/actions/act%2F1/claim", { payload_hash: "h1" }],
    ["POST", "https://oncerail.com/v1/actions/act%2F1/claim", { payload_hash: "h1", claim_ttl_seconds: 30 }],
  ]);
  assert.equal(m.calls[1].headers.authorization, "Bearer agent");
});

test("listReconciliation uses the approver key and rejects a missing approverKey", async () => {
  const m = mockFetch(() => ({
    body: { actions: [{ action_id: "act_r", status: "needs_reconciliation", reason: "claim_expired_before_commit", receipt_url: "https://oncerail.com/receipts/r" }] },
  }));
  const client = new OnceRail({ apiKey: "agent", fetch: m.fetch });
  assert.throws(() => client.listReconciliation(), /approverKey is required/);
  assert.throws(() => client.listReconciliation({}), /approverKey is required/);
  assert.equal(m.calls.length, 0);
  const listed = await client.listReconciliation({ approverKey: "approver" });
  assert.equal(listed.actions[0].status, "needs_reconciliation");
  assert.equal(listed.actions[0].receiptUrl, "https://oncerail.com/receipts/r");
  assert.equal(m.calls[0].method, "GET");
  assert.equal(m.calls[0].url, "https://oncerail.com/v1/reconciliation");
  assert.equal(m.calls[0].headers.authorization, "Bearer approver");
});

test("reconcile posts OpenAPI body fields with the approver key", async () => {
  const m = mockFetch(() => ({
    body: {
      action_id: "act_r",
      status: "committed",
      reconciliation_resolution: "reconciled_succeeded",
      reconciliation_owner: "finance",
      provider_evidence: "re_123",
      receipt_url: "https://oncerail.com/receipts/r",
    },
  }));
  const client = new OnceRail({ apiKey: "agent", fetch: m.fetch });
  assert.throws(
    () => client.reconcile("act_r", { resolution: "reconciled_succeeded" }),
    /approverKey is required/,
  );
  assert.equal(m.calls.length, 0);
  const resolved = await client.reconcile("act/r", {
    approverKey: "approver",
    owner: "finance",
    providerEvidence: "re_123",
    resolution: "reconciled_succeeded",
    providerReceiptId: "re_123",
    notes: "matched in Stripe",
  });
  assert.equal(resolved.status, "committed");
  assert.equal(resolved.receiptUrl, "https://oncerail.com/receipts/r");
  assert.equal(m.calls[0].method, "POST");
  assert.equal(m.calls[0].url, "https://oncerail.com/v1/actions/act%2Fr/reconcile");
  assert.equal(m.calls[0].headers.authorization, "Bearer approver");
  assert.deepEqual(m.calls[0].body, {
    owner: "finance",
    provider_evidence: "re_123",
    resolution: "reconciled_succeeded",
    provider_receipt_id: "re_123",
    notes: "matched in Stripe",
  });
});
