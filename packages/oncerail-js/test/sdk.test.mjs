import { test } from "node:test";
import assert from "node:assert/strict";
import { OnceRail, OnceRailError } from "../dist/index.js";

function mockFetch(handler) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init.method, headers: init.headers, body });
    const out = await handler({ url, method: init.method, headers: init.headers, body, calls });
    const status = out.status ?? 200;
    return new Response(JSON.stringify(out.body ?? {}), {
      status,
      headers: { "content-type": "application/json", "x-request-id": "req_test" },
    });
  };
  return { fetch, calls };
}

const input = {
  idempotencyKey: "refund_ch_123",
  agentId: "billing-agent",
  actionType: "stripe.refund",
  targetRef: "ch_123",
  summary: "Refund $25.00",
  metadata: { amount: 25, recipient_count: 1, currency: "USD" },
};

test("check sends snake_case body, bearer auth and workspace header", async () => {
  const m = mockFetch(() => ({
    body: { status: "proceed", action_id: "act_1", commit_token: "oct_1", payload_hash: "abc", policy_reason: "ok", dropped_metadata_keys: [] },
  }));
  const client = new OnceRail({ apiKey: "or_agent_test", fetch: m.fetch, workspaceId: "ws_1", baseUrl: "https://oncerail.com/" });
  const res = await client.check(input);
  assert.equal(res.status, "proceed");
  assert.equal(m.calls.length, 1);
  assert.equal(m.calls[0].url, "https://oncerail.com/v1/actions/check");
  assert.equal(m.calls[0].method, "POST");
  assert.equal(m.calls[0].headers.authorization, "Bearer or_agent_test");
  assert.equal(m.calls[0].headers["x-oncerail-workspace"], "ws_1");
  assert.equal(m.calls[0].headers["content-type"], "application/json");
  assert.deepEqual(m.calls[0].body, {
    idempotency_key: "refund_ch_123",
    agent_id: "billing-agent",
    action_type: "stripe.refund",
    target_ref: "ch_123",
    summary: "Refund $25.00",
    metadata: { amount: 25, recipient_count: 1, currency: "USD" },
  });
});

test("commit, rollback, getAction and listActions hit the documented paths", async () => {
  const m = mockFetch(({ url }) => ({ body: url.includes("?") || url.endsWith("/v1/actions") ? { workspace_id: "ws_1", actions: [] } : { action_id: "act_1", status: "committed", rollback_token: "ort_1" } }));
  const client = new OnceRail({ apiKey: "k", fetch: m.fetch });
  await client.commit("act_1", { commitToken: "oct_1", payloadHash: "abc", outcome: "succeeded", providerReceiptId: "re_1", rollbackUrl: "https://example.com/rb" });
  await client.rollback("act_1", { rollbackToken: "ort_1", reversalProof: "rb_1", actor: "billing-agent" });
  await client.getAction("act_1");
  await client.listActions({ limit: 5 });
  assert.deepEqual(m.calls.map((c) => [c.method, c.url]), [
    ["POST", "https://oncerail.com/v1/actions/act_1/commit"],
    ["POST", "https://oncerail.com/v1/actions/act_1/rollback"],
    ["GET", "https://oncerail.com/v1/actions/act_1"],
    ["GET", "https://oncerail.com/v1/actions?limit=5"],
  ]);
  assert.deepEqual(m.calls[0].body, {
    commit_token: "oct_1",
    payload_hash: "abc",
    outcome: "succeeded",
    provider_receipt_id: "re_1",
    rollback_url: "https://example.com/rb",
  });
  assert.deepEqual(m.calls[1].body, { rollback_token: "ort_1", reversal_proof: "rb_1", actor: "billing-agent" });
  assert.equal(m.calls[2].body, undefined);
});

test("decide uses the approver key, not the agent key", async () => {
  const m = mockFetch(() => ({ body: { status: "approved", action_id: "act_2", commit_token: "oct_2", payload_hash: "h2" } }));
  const client = new OnceRail({ apiKey: "agent_key", fetch: m.fetch });
  const d = await client.decide("act_2", { decision: "approved", actor: "ops", payloadHash: "h2" }, "approver_key");
  assert.equal(d.commit_token, "oct_2");
  assert.equal(m.calls[0].headers.authorization, "Bearer approver_key");
  assert.deepEqual(m.calls[0].body, { decision: "approved", actor: "ops", payload_hash: "h2" });
});

test("HTTP errors become OnceRailError with status and code", async () => {
  const m = mockFetch(() => ({ status: 409, body: { error: "payload_hash_mismatch", message: "payload_hash does not match the locked action." } }));
  const client = new OnceRail({ apiKey: "k", fetch: m.fetch });
  await assert.rejects(
    () => client.commit("act_1", { commitToken: "oct", payloadHash: "bad", outcome: "succeeded", providerReceiptId: "re" }),
    (err) => {
      assert.ok(err instanceof OnceRailError);
      assert.equal(err.status, 409);
      assert.equal(err.code, "payload_hash_mismatch");
      assert.equal(err.requestId, "req_test");
      return true;
    },
  );
});

test("runOnce proceed executes fn once and commits the receipt", async () => {
  const m = mockFetch(({ url }) => {
    if (url.endsWith("/check")) return { body: { status: "proceed", action_id: "act_1", payload_hash: "h1" } };
    if (url.endsWith("/claim")) return { body: { status: "proceed", action_id: "act_1", commit_token: "oct_1", payload_hash: "h1" } };
    return { body: { action_id: "act_1", status: "committed", provider_receipt_id: "re_1", rollback_token: "ort_1" } };
  });
  const client = new OnceRail({ apiKey: "k", fetch: m.fetch });
  let runs = 0;
  const out = await client.runOnce(input, async (ctx) => {
    runs++;
    assert.equal(ctx.commitToken, "oct_1");
    assert.equal(ctx.payloadHash, "h1");
    return { id: "re_1" };
  });
  assert.equal(runs, 1);
  assert.equal(out.status, "executed");
  assert.equal(out.executed, true);
  assert.equal(out.providerReceiptId, "re_1");
  assert.equal(out.rollbackToken, "ort_1");
  assert.equal(m.calls[1].url, "https://oncerail.com/v1/actions/act_1/claim");
  assert.deepEqual(m.calls[1].body, { payload_hash: "h1" });
  assert.equal(m.calls[2].url, "https://oncerail.com/v1/actions/act_1/commit");
  assert.deepEqual(m.calls[2].body, { commit_token: "oct_1", payload_hash: "h1", outcome: "succeeded", provider_receipt_id: "re_1" });
});

test("runOnce duplicate does not execute fn", async () => {
  const m = mockFetch(() => ({
    body: { status: "duplicate", action_id: "act_1", provider_receipt_id: "re_1", original_timestamp: "2026-12-25T20:00:00.000Z", action_status: "committed", payload_hash: "h1" },
  }));
  const client = new OnceRail({ apiKey: "k", fetch: m.fetch });
  let runs = 0;
  const out = await client.runOnce(input, () => { runs++; return "re_x"; });
  assert.equal(runs, 0);
  assert.equal(out.status, "duplicate");
  assert.equal(out.executed, false);
  assert.equal(out.providerReceiptId, "re_1");
  assert.equal(m.calls.length, 1);
});

test("runOnce awaiting_approval does not execute and returns approval url", async () => {
  const m = mockFetch(() => ({
    body: { status: "awaiting_approval", action_id: "act_9", approval_id: "apr_9", payload_hash: "h9", expires_at: "2026-12-25T21:00:00.000Z", policy_reason: "amount 250 is at or above the auto-approve threshold of 50." },
  }));
  const client = new OnceRail({ apiKey: "k", fetch: m.fetch });
  let runs = 0;
  const out = await client.runOnce({ ...input, metadata: { amount: 250, recipient_count: 1 } }, () => { runs++; return "re"; });
  assert.equal(runs, 0);
  assert.equal(out.status, "awaiting_approval");
  assert.equal(out.approvalId, "apr_9");
  assert.equal(out.approvalUrl, "https://oncerail.com/approvals/act_9");
});

test("runOnce denied does not execute", async () => {
  const m = mockFetch(() => ({ body: { status: "denied", action_id: "act_d", payload_hash: "hd", policy_reason: "Action type billing.delete_account is denied by workspace policy." } }));
  const client = new OnceRail({ apiKey: "k", fetch: m.fetch });
  let runs = 0;
  const out = await client.runOnce({ ...input, actionType: "billing.delete_account" }, () => { runs++; return "x"; });
  assert.equal(runs, 0);
  assert.equal(out.status, "denied");
  assert.match(out.reason, /denied/);
});

test("runOnce waits until approved, claims the commit token, then commits", async () => {
  let polls = 0;
  const m = mockFetch(({ url, method }) => {
    if (url.endsWith("/check")) return { body: { status: "awaiting_approval", action_id: "act_9", approval_id: "apr_9", payload_hash: "h9", expires_at: "x" } };
    if (method === "GET") {
      polls++;
      return { body: { action_id: "act_9", status: polls < 2 ? "awaiting_approval" : "approved", policy_decision: "awaiting_approval", payload_hash: "h9", audit_events: [], hash_chain_valid: true } };
    }
    if (url.endsWith("/claim")) return { body: { action_id: "act_9", status: "proceed", commit_token: "oct_claimed", payload_hash: "h9", expires_at: null } };
    return { body: { action_id: "act_9", status: "committed", rollback_token: "ort_9" } };
  });
  const client = new OnceRail({ apiKey: "k", fetch: m.fetch });
  let runs = 0;
  const done = await client.runOnce(input, (ctx) => {
    runs++;
    assert.equal(ctx.commitToken, "oct_claimed");
    assert.equal(ctx.check.status, "proceed");
    return "re_9";
  }, { waitForApprovalMs: 1000, pollIntervalMs: 1 });
  assert.equal(done.status, "executed");
  assert.equal(runs, 1);
  const claimCall = m.calls.find((c) => c.url.endsWith("/claim"));
  assert.equal(claimCall.method, "POST");
  assert.equal(claimCall.url, "https://oncerail.com/v1/actions/act_9/claim");
  assert.deepEqual(claimCall.body, { payload_hash: "h9" });
  const commitCall = m.calls.find((c) => c.url.endsWith("/commit"));
  assert.equal(commitCall.body.commit_token, "oct_claimed");
  assert.equal(commitCall.body.payload_hash, "h9");
});

test("runOnce still accepts an explicit commitToken for an approved action without claiming", async () => {
  const m = mockFetch(({ url, method }) => {
    if (url.endsWith("/check")) return { body: { status: "awaiting_approval", action_id: "act_9", approval_id: "apr_9", payload_hash: "h9", expires_at: "x" } };
    if (method === "GET") return { body: { action_id: "act_9", status: "approved", policy_decision: "awaiting_approval", payload_hash: "h9", audit_events: [], hash_chain_valid: true } };
    if (url.endsWith("/claim")) return { status: 500, body: { error: "should_not_claim" } };
    return { body: { action_id: "act_9", status: "committed", rollback_token: "ort_9" } };
  });
  const client = new OnceRail({ apiKey: "k", fetch: m.fetch });
  const done = await client.runOnce(input, () => "re_9", { waitForApprovalMs: 1000, pollIntervalMs: 1, commitToken: "oct_from_approver" });
  assert.equal(done.status, "executed");
  assert.equal(m.calls.some((c) => c.url.endsWith("/claim")), false);
  const commitCall = m.calls.find((c) => c.url.endsWith("/commit"));
  assert.equal(commitCall.body.commit_token, "oct_from_approver");
});

test("runOnce resumes an approved action when a later check returns duplicate locked", async () => {
  const m = mockFetch(({ url, method }) => {
    if (url.endsWith("/check")) return { body: { status: "duplicate", action_id: "act_9", provider_receipt_id: null, original_timestamp: "t", action_status: "locked", payload_hash: "h9" } };
    if (method === "GET") return { body: { action_id: "act_9", status: "locked", policy_decision: "awaiting_approval", payload_hash: "h9", audit_events: [], hash_chain_valid: true } };
    return { body: { action_id: "act_9", status: "committed", rollback_token: null } };
  });
  const client = new OnceRail({ apiKey: "k", fetch: m.fetch });
  let runs = 0;
  const out = await client.runOnce(input, () => { runs++; return { providerReceiptId: "re_9" }; }, { commitToken: "oct_from_approver" });
  assert.equal(out.status, "executed");
  assert.equal(runs, 1);
});

test("runOnce does not resume a plain locked duplicate without approval history", async () => {
  const m = mockFetch(({ url, method }) => {
    if (url.endsWith("/check")) return { body: { status: "duplicate", action_id: "act_1", provider_receipt_id: null, original_timestamp: "t", action_status: "locked", payload_hash: "h1" } };
    if (method === "GET") return { body: { action_id: "act_1", status: "locked", policy_decision: "proceed", payload_hash: "h1", audit_events: [], hash_chain_valid: true } };
    return { body: {} };
  });
  const client = new OnceRail({ apiKey: "k", fetch: m.fetch });
  let runs = 0;
  const out = await client.runOnce(input, () => { runs++; return "re"; }, { commitToken: "oct_1" });
  assert.equal(runs, 0);
  assert.equal(out.status, "duplicate");
});

test("runOnce reports rejected approvals without executing", async () => {
  const m = mockFetch(({ url }) => {
    if (url.endsWith("/check")) return { body: { status: "awaiting_approval", action_id: "act_r", approval_id: "apr_r", payload_hash: "hr", expires_at: "x" } };
    return { body: { action_id: "act_r", status: "rejected", policy_decision: "awaiting_approval", audit_events: [], hash_chain_valid: true } };
  });
  const client = new OnceRail({ apiKey: "k", fetch: m.fetch });
  let runs = 0;
  const out = await client.runOnce(input, () => { runs++; return "re"; }, { waitForApprovalMs: 50, pollIntervalMs: 1 });
  assert.equal(runs, 0);
  assert.equal(out.status, "rejected");
});

test("runOnce rethrows side-effect errors and leaves the action uncommitted by default", async () => {
  const m = mockFetch(({ url }) => url.endsWith("/claim")
    ? { body: { status: "proceed", action_id: "act_1", commit_token: "oct_1", payload_hash: "h1" } }
    : { body: { status: "proceed", action_id: "act_1", payload_hash: "h1" } });
  const client = new OnceRail({ apiKey: "k", fetch: m.fetch });
  await assert.rejects(() => client.runOnce(input, () => { throw new Error("stripe timeout"); }), /stripe timeout/);
  assert.equal(m.calls.length, 2);
  assert.equal(m.calls[1].url.endsWith("/claim"), true);
});

test("runOnce can commit outcome failed when the side effect throws", async () => {
  const m = mockFetch(({ url }) => url.endsWith("/check")
    ? { body: { status: "proceed", action_id: "act_1", payload_hash: "h1" } }
    : url.endsWith("/claim")
      ? { body: { status: "proceed", action_id: "act_1", commit_token: "oct_1", payload_hash: "h1" } }
      : { body: { action_id: "act_1", status: "failed" } });
  const client = new OnceRail({ apiKey: "k", fetch: m.fetch });
  await assert.rejects(() => client.runOnce(input, () => { throw new Error("card_declined"); }, { commitFailureOnError: () => "err_card_declined" }), /card_declined/);
  assert.equal(m.calls[2].body.outcome, "failed");
  assert.equal(m.calls[2].body.provider_receipt_id, "err_card_declined");
});

test("constructor requires an api key", () => {
  const prev = process.env.ONCERAIL_API_KEY;
  delete process.env.ONCERAIL_API_KEY;
  assert.throws(() => new OnceRail({ fetch: async () => new Response("{}") }), /apiKey is required/);
  if (prev !== undefined) process.env.ONCERAIL_API_KEY = prev;
});

test("claim posts to /v1/actions/{id}/claim and returns the single-use token", async () => {
  const m = mockFetch(() => ({
    body: { action_id: "act/9", status: "proceed", commit_token: "oct_claimed", payload_hash: "h9", expires_at: "2026-12-25T22:00:00.000Z" },
  }));
  const client = new OnceRail({ apiKey: "agent_key", fetch: m.fetch, workspaceId: "ws_1" });
  const claimed = await client.claim("act/9", { payloadHash: "h9" });
  assert.equal(claimed.status, "proceed");
  assert.equal(claimed.commit_token, "oct_claimed");
  assert.equal(claimed.payload_hash, "h9");
  assert.equal(claimed.expires_at, "2026-12-25T22:00:00.000Z");
  assert.equal(m.calls.length, 1);
  assert.equal(m.calls[0].method, "POST");
  assert.equal(m.calls[0].url, "https://oncerail.com/v1/actions/act%2F9/claim");
  assert.equal(m.calls[0].headers.authorization, "Bearer agent_key");
  assert.equal(m.calls[0].headers["x-oncerail-workspace"], "ws_1");
  assert.deepEqual(m.calls[0].body, { payload_hash: "h9" });
});

test("claim surfaces HTTP 409 when the action is not approved or already claimed", async () => {
  const m = mockFetch(() => ({ status: 409, body: { error: "invalid_state", message: "Action is not approved or the commit token was already claimed." } }));
  const client = new OnceRail({ apiKey: "agent_key", fetch: m.fetch });
  await assert.rejects(
    () => client.claim("act_9", { payloadHash: "h9" }),
    (err) => {
      assert.ok(err instanceof OnceRailError);
      assert.equal(err.status, 409);
      assert.equal(err.code, "invalid_state");
      return true;
    },
  );
  assert.equal(m.calls[0].url, "https://oncerail.com/v1/actions/act_9/claim");
});

test("runOnce claims an approved duplicate and does not execute when claim returns 409", async () => {
  const m = mockFetch(({ url, method }) => {
    if (url.endsWith("/check")) return { body: { status: "duplicate", action_id: "act_9", provider_receipt_id: null, original_timestamp: "t", action_status: "approved", payload_hash: "h9" } };
    if (method === "GET") return { body: { action_id: "act_9", status: "approved", policy_decision: "awaiting_approval", payload_hash: "h9", audit_events: [], hash_chain_valid: true } };
    if (url.endsWith("/claim")) return { body: { action_id: "act_9", status: "proceed", commit_token: "oct_claimed", payload_hash: "h9", expires_at: null } };
    return { body: { action_id: "act_9", status: "committed", rollback_token: "ort_9" } };
  });
  const client = new OnceRail({ apiKey: "k", fetch: m.fetch });
  let runs = 0;
  const out = await client.runOnce(input, () => { runs++; return { providerReceiptId: "re_9" }; });
  assert.equal(out.status, "executed");
  assert.equal(runs, 1);
  assert.equal(m.calls.find((c) => c.url.endsWith("/commit")).body.commit_token, "oct_claimed");

  const conflict = mockFetch(({ url, method }) => {
    if (url.endsWith("/check")) return { body: { status: "duplicate", action_id: "act_9", provider_receipt_id: null, original_timestamp: "t", action_status: "approved", payload_hash: "h9", message: "already locked" } };
    if (method === "GET") return { body: { action_id: "act_9", status: "approved", policy_decision: "awaiting_approval", payload_hash: "h9" } };
    if (url.endsWith("/claim")) return { status: 409, body: { error: "conflict", message: "commit token already claimed" } };
    return { body: {} };
  });
  const client2 = new OnceRail({ apiKey: "k", fetch: conflict.fetch });
  let runs2 = 0;
  const skipped = await client2.runOnce(input, () => { runs2++; return "re"; });
  assert.equal(runs2, 0);
  assert.equal(skipped.status, "duplicate");
  assert.equal(skipped.executed, false);
  assert.match(skipped.reason, /already claimed/);
});

test("baseUrl must be https unless it points at loopback", () => {
  const fetch = async () => new Response("{}");
  for (const bad of ["http://example.com", "http://oncerail.com", "http://localhost.evil.com", "http://192.168.1.10:3000", "ftp://localhost", "oncerail.com"]) {
    assert.throws(() => new OnceRail({ apiKey: "k", fetch, baseUrl: bad }), /baseUrl/, bad);
  }
  for (const ok of ["https://oncerail.com", "http://localhost:3000", "http://127.0.0.1:8080", "http://[::1]:3000", "HTTP://LOCALHOST:3000"]) {
    assert.equal(new OnceRail({ apiKey: "k", fetch, baseUrl: ok }).baseUrl, ok.replace(/\/+$/, ""), ok);
  }
  assert.equal(new OnceRail({ apiKey: "k", fetch }).baseUrl, "https://oncerail.com");
});

test("caller headers cannot override Authorization", async () => {
  const m = mockFetch(() => ({ body: { status: "proceed", action_id: "act_1" } }));
  const client = new OnceRail({
    apiKey: "or_agent_test",
    fetch: m.fetch,
    headers: { Authorization: "Bearer attacker", authorization: "Bearer attacker2", AUTHORIZATION: "Bearer attacker3", "X-Trace": "t1" },
  });
  await client.check(input);
  const sent = new Headers(m.calls[0].headers);
  assert.equal(sent.get("authorization"), "Bearer or_agent_test");
  assert.equal(sent.get("x-trace"), "t1");
  const authKeys = Object.keys(m.calls[0].headers).filter((k) => k.toLowerCase() === "authorization");
  assert.deepEqual(authKeys, ["authorization"]);
});

test("decide keeps the approver key even when caller headers set Authorization", async () => {
  const m = mockFetch(() => ({ body: { status: "approved" } }));
  const client = new OnceRail({ apiKey: "or_agent_test", fetch: m.fetch, headers: { authorization: "Bearer attacker" } });
  await client.decide("act_1", { decision: "approved", actor: "steven", payloadHash: "abc" }, "or_approver_test");
  assert.equal(new Headers(m.calls[0].headers).get("authorization"), "Bearer or_approver_test");
});
