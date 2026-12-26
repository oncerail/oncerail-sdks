// Self-contained node:test suite for the Vercel AI SDK refund tool.
// Starts a local mock OnceRail ledger on 127.0.0.1 and uses a fake Stripe refund.
// Needs the JS SDK built first: (cd packages/oncerail-js && npm install && npm test)
//   node --test examples/vercel-ai-sdk/test/*.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { OnceRail, createRefundGuard, createRefundTool } from "../refundTool.mjs";

function createLedger() {
  const actions = new Map();
  const byKey = new Map();
  const requests = [];
  let seq = 0;
  const conflict = (error, message) => ({ status: 409, body: { error, message } });

  function check(body) {
    const key = body.idempotency_key;
    const amount = body.metadata?.amount ?? 0;
    if (byKey.has(key)) {
      const a = actions.get(byKey.get(key));
      if (a.status === "awaiting_approval") {
        return { body: { status: "awaiting_approval", action_id: a.action_id, approval_id: a.approval_id, payload_hash: a.payload_hash, expires_at: "2026-12-27T00:00:00.000Z", duplicate_check: true } };
      }
      return { body: { status: "duplicate", action_id: a.action_id, payload_hash: a.payload_hash, provider_receipt_id: a.provider_receipt_id, action_status: a.status, original_timestamp: "2026-12-26T10:00:00.000Z" } };
    }
    seq += 1;
    const a = { action_id: `act_${seq}`, idempotency_key: key, payload_hash: `hash_${seq}`, status: "locked", provider_receipt_id: null, commit_token: null, claimed: false, policy_decision: null };
    actions.set(a.action_id, a);
    byKey.set(key, a.action_id);
    if (amount >= 1000) {
      a.status = "denied";
      return { body: { status: "denied", action_id: a.action_id, payload_hash: a.payload_hash, policy_reason: "Denied: amount exceeds workspace limit." } };
    }
    if (amount >= 100) {
      a.status = "awaiting_approval";
      a.policy_decision = "awaiting_approval";
      a.approval_id = `apr_${seq}`;
      return { body: { status: "awaiting_approval", action_id: a.action_id, approval_id: a.approval_id, payload_hash: a.payload_hash, expires_at: "2026-12-27T00:00:00.000Z", policy_reason: "Human approval required: amount >= 100." } };
    }
    a.commit_token = `oct_${seq}`;
    return { body: { status: "proceed", action_id: a.action_id, commit_token: a.commit_token, payload_hash: a.payload_hash } };
  }

  function route(method, path, body) {
    if (method === "POST" && path === "/v1/actions/check") return check(body);
    const m = path.match(/^\/v1\/actions\/([^/]+)(?:\/(claim|commit))?$/);
    if (!m) return { status: 404, body: { error: "not_found" } };
    const a = actions.get(decodeURIComponent(m[1]));
    if (!a) return { status: 404, body: { error: "not_found" } };
    if (method === "GET" && !m[2]) return { body: { ...a, audit_events: [], hash_chain_valid: true } };
    if (method === "POST" && m[2] === "claim") {
      if (a.status !== "approved" || a.claimed) return conflict("claim_conflict", "Action is not approved or the token was already claimed.");
      a.claimed = true;
      a.status = "locked";
      a.commit_token = `oct_claim_${a.action_id}`;
      return { body: { action_id: a.action_id, status: "proceed", commit_token: a.commit_token, payload_hash: a.payload_hash, expires_at: null } };
    }
    if (method === "POST" && m[2] === "commit") {
      if (a.status !== "locked" || body.commit_token !== a.commit_token) return conflict("invalid_commit_token", "Commit token is invalid or already used.");
      if (body.payload_hash !== a.payload_hash) return conflict("payload_hash_mismatch", "payload_hash does not match the locked action.");
      a.status = body.outcome === "succeeded" ? "committed" : "failed";
      a.provider_receipt_id = body.provider_receipt_id;
      a.commit_token = null;
      return { body: { ...a, rollback_token: `ort_${a.action_id}` } };
    }
    return { status: 404, body: { error: "not_found" } };
  }

  return { actions, requests, route, decide: (id, decision) => { actions.get(id).status = decision; } };
}

const ledger = createLedger();
let server;
let baseUrl;

before(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      const path = req.url.split("?")[0];
      ledger.requests.push({ method: req.method, path, body, auth: req.headers.authorization });
      const out = req.headers.authorization !== "Bearer oak_test_agent"
        ? { status: 401, body: { error: "unauthorized" } }
        : ledger.route(req.method, path, body);
      res.writeHead(out.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(out.body));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((resolve) => server.close(resolve)));

function setup() {
  const client = new OnceRail({ apiKey: "oak_test_agent", baseUrl });
  const stripeCalls = [];
  const refund = async ({ chargeId, amount, currency }) => {
    stripeCalls.push({ chargeId, amount, currency });
    return { id: `re_${chargeId}_${stripeCalls.length}` };
  };
  return { client, refund, stripeCalls, guard: createRefundGuard({ client, refund }) };
}

const commitsFor = (id) => ledger.requests.filter((r) => r.path === `/v1/actions/${id}/commit`).map((r) => r.body);

test("proceed: refunds once and commits the Stripe receipt", async () => {
  const { guard, stripeCalls } = setup();
  const out = await guard.issueStripeRefund({ chargeId: "ch_proceed", amount: 25 });
  assert.equal(out.status, "executed");
  assert.equal(out.executed, true);
  assert.equal(out.providerReceiptId, "re_ch_proceed_1");
  assert.equal(out.rollbackToken, `ort_${out.actionId}`);
  assert.deepEqual(stripeCalls, [{ chargeId: "ch_proceed", amount: 25, currency: "USD" }]);
  const checkReq = ledger.requests.find((r) => r.path === "/v1/actions/check" && r.body.idempotency_key === "refund_ch_proceed");
  assert.equal(checkReq.auth, "Bearer oak_test_agent");
  assert.equal(checkReq.body.action_type, "stripe.refund");
  assert.equal(checkReq.body.target_ref, "ch_proceed");
  const commits = commitsFor(out.actionId);
  assert.equal(commits.length, 1);
  assert.equal(commits[0].payload_hash, out.payloadHash);
  assert.equal(commits[0].outcome, "succeeded");
  assert.equal(commits[0].provider_receipt_id, "re_ch_proceed_1");
  assert.ok(commits[0].commit_token.startsWith("oct_"));
});

test("duplicate retry: returns the original receipt without refunding twice", async () => {
  const { guard, stripeCalls } = setup();
  const first = await guard.issueStripeRefund({ chargeId: "ch_retry", amount: 25 });
  const retry = await guard.issueStripeRefund({ chargeId: "ch_retry", amount: 25 });
  assert.equal(retry.status, "duplicate");
  assert.equal(retry.executed, false);
  assert.equal(retry.actionId, first.actionId);
  assert.equal(retry.providerReceiptId, first.providerReceiptId);
  assert.equal(stripeCalls.length, 1);
});

test("awaiting_approval: pauses with approval URL, then claim -> refund -> commit on resume", async () => {
  const { guard, stripeCalls } = setup();
  const paused = await guard.issueStripeRefund({ chargeId: "ch_gate", amount: 250 });
  assert.equal(paused.status, "awaiting_approval");
  assert.equal(paused.approvalUrl, `${baseUrl}/approvals/${paused.actionId}`);
  assert.equal(stripeCalls.length, 0);

  const still = await guard.resumeAfterApproval(paused.actionId, { chargeId: "ch_gate", amount: 250 });
  assert.equal(still.status, "awaiting_approval");
  const again = await guard.issueStripeRefund({ chargeId: "ch_gate", amount: 250 });
  assert.equal(again.status, "awaiting_approval");
  assert.equal(again.actionId, paused.actionId);
  assert.equal(stripeCalls.length, 0);

  ledger.decide(paused.actionId, "approved");
  const done = await guard.resumeAfterApproval(paused.actionId, { chargeId: "ch_gate", amount: 250 });
  assert.equal(done.status, "executed");
  assert.equal(done.via, "approval");
  assert.equal(done.providerReceiptId, "re_ch_gate_1");
  assert.equal(stripeCalls.length, 1);
  assert.ok(ledger.requests.some((r) => r.path === `/v1/actions/${paused.actionId}/claim`));
  const commits = commitsFor(paused.actionId);
  assert.equal(commits[0].commit_token, `oct_claim_${paused.actionId}`);
  assert.equal(commits[0].payload_hash, paused.payloadHash);

  const replay = await guard.resumeAfterApproval(paused.actionId, { chargeId: "ch_gate", amount: 250 });
  assert.equal(replay.status, "duplicate");
  assert.equal(replay.providerReceiptId, "re_ch_gate_1");
  const retry = await guard.issueStripeRefund({ chargeId: "ch_gate", amount: 250 });
  assert.equal(retry.status, "duplicate");
  assert.equal(retry.providerReceiptId, "re_ch_gate_1");
  assert.equal(stripeCalls.length, 1);
});

test("tool retry after approval reports resumeRequired and does not refund", async () => {
  const { guard, stripeCalls } = setup();
  const paused = await guard.issueStripeRefund({ chargeId: "ch_reenter", amount: 300 });
  ledger.decide(paused.actionId, "approved");
  const retry = await guard.issueStripeRefund({ chargeId: "ch_reenter", amount: 300 });
  assert.equal(retry.status, "duplicate");
  assert.equal(retry.resumeRequired, true);
  assert.equal(stripeCalls.length, 0);
  const done = await guard.resumeAfterApproval(paused.actionId, { chargeId: "ch_reenter", amount: 300 });
  assert.equal(done.status, "executed");
  assert.equal(stripeCalls.length, 1);
});

test("409 claim conflict: second resume does not refund again", async () => {
  const { guard, stripeCalls } = setup();
  const paused = await guard.issueStripeRefund({ chargeId: "ch_race", amount: 400 });
  ledger.decide(paused.actionId, "approved");
  const winner = await guard.resumeAfterApproval(paused.actionId, { chargeId: "ch_race", amount: 400 });
  assert.equal(winner.status, "executed");
  // A second worker that read "approved" before the winner claimed.
  ledger.actions.get(paused.actionId).status = "approved";
  const loser = await guard.resumeAfterApproval(paused.actionId, { chargeId: "ch_race", amount: 400 });
  assert.equal(loser.status, "claim_conflict");
  assert.equal(loser.executed, false);
  assert.equal(stripeCalls.length, 1);
});

test("concurrent resumes refund exactly once", async () => {
  const { refund, stripeCalls } = setup();
  const guard = createRefundGuard({ client: new OnceRail({ apiKey: "oak_test_agent", baseUrl }), refund });
  const paused = await guard.issueStripeRefund({ chargeId: "ch_conc", amount: 150 });
  ledger.decide(paused.actionId, "approved");
  const results = await Promise.all(
    Array.from({ length: 6 }, () =>
      createRefundGuard({ client: new OnceRail({ apiKey: "oak_test_agent", baseUrl }), refund })
        .resumeAfterApproval(paused.actionId, { chargeId: "ch_conc", amount: 150 })),
  );
  assert.equal(results.filter((r) => r.status === "executed").length, 1);
  assert.ok(results.every((r) => ["executed", "claim_conflict", "duplicate"].includes(r.status)));
  assert.equal(stripeCalls.length, 1);
});

test("rejected approval never refunds", async () => {
  const { guard, stripeCalls } = setup();
  const paused = await guard.issueStripeRefund({ chargeId: "ch_reject", amount: 500 });
  ledger.decide(paused.actionId, "rejected");
  const out = await guard.resumeAfterApproval(paused.actionId, { chargeId: "ch_reject", amount: 500 });
  assert.equal(out.status, "rejected");
  const retry = await guard.issueStripeRefund({ chargeId: "ch_reject", amount: 500 });
  assert.equal(retry.status, "rejected");
  assert.equal(stripeCalls.length, 0);
});

test("denied: returns the policy denial without calling Stripe", async () => {
  const { guard, stripeCalls } = setup();
  const out = await guard.issueStripeRefund({ chargeId: "ch_denied", amount: 5000 });
  assert.equal(out.status, "denied");
  assert.equal(out.executed, false);
  assert.match(out.reason, /limit/);
  assert.equal(stripeCalls.length, 0);
});

test("Stripe failure leaves the lock held, so a retry is a duplicate", async () => {
  const { client } = setup();
  let calls = 0;
  const guard = createRefundGuard({ client, refund: async () => { calls += 1; throw new Error("stripe timeout"); } });
  await assert.rejects(guard.issueStripeRefund({ chargeId: "ch_timeout", amount: 25 }), /stripe timeout/);
  const retry = await guard.issueStripeRefund({ chargeId: "ch_timeout", amount: 25 });
  assert.equal(retry.status, "duplicate");
  assert.equal(calls, 1);
});

test("tool definition matches the Vercel AI SDK tool({ description, parameters, execute }) shape", async () => {
  const { client, refund, stripeCalls } = setup();
  const def = createRefundTool({ client, refund });
  assert.equal(typeof def.description, "string");
  assert.equal(def.parameters.type, "object");
  assert.deepEqual(def.parameters.required, ["chargeId", "amount"]);
  assert.equal(typeof def.execute, "function");
  assert.equal(typeof def.guard.resumeAfterApproval, "function");
  // Stand-in for tool() from "ai": accepts { description, parameters, execute }.
  const tool = (d) => ({ type: "function", ...d });
  const t = tool(def);
  const first = await t.execute({ chargeId: "ch_tool", amount: 25 }, { toolCallId: "call_1", messages: [] });
  const second = await t.execute({ chargeId: "ch_tool", amount: 25 }, { toolCallId: "call_2", messages: [] });
  assert.equal(first.status, "executed");
  assert.equal(second.status, "duplicate");
  assert.equal(second.providerReceiptId, first.providerReceiptId);
  assert.equal(stripeCalls.length, 1);

  const gated = await t.execute({ chargeId: "ch_tool_gate", amount: 250 });
  assert.equal(gated.status, "awaiting_approval");
  assert.equal(gated.approvalUrl, `${baseUrl}/approvals/${gated.actionId}`);
  const denied = await t.execute({ chargeId: "ch_tool_denied", amount: 5000 });
  assert.equal(denied.status, "denied");
  assert.equal(stripeCalls.length, 1);
});

test("a zod schema can replace the JSON Schema parameters", () => {
  const { client, refund } = setup();
  const zodLike = { _def: { typeName: "ZodObject" } };
  assert.equal(createRefundTool({ client, refund, parameters: zodLike }).parameters, zodLike);
  const v5 = createRefundTool({ client, refund, inputSchema: zodLike });
  assert.equal(v5.inputSchema, zodLike);
  assert.equal("parameters" in v5, false);
});

test("invalid tool input is rejected before OnceRail is called", async () => {
  const { client, refund, stripeCalls } = setup();
  const def = createRefundTool({ client, refund });
  const before = ledger.requests.length;
  await assert.rejects(def.execute({ amount: 25 }), /chargeId/);
  await assert.rejects(def.execute({ chargeId: "ch_bad", amount: -1 }), /amount/);
  assert.equal(ledger.requests.length, before);
  assert.equal(stripeCalls.length, 0);
});
