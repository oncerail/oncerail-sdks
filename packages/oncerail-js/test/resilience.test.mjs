import { test } from "node:test";
import assert from "node:assert/strict";
import { OnceRail, OnceRailError, OnceRailUnavailableError, isBypassedFailOpen } from "../dist/index.js";

const input = {
  idempotencyKey: "crm_update_42",
  agentId: "crm-agent",
  actionType: "crm.update",
  targetRef: "contact_42",
  summary: "Update contact 42",
};

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function recordingFetch(handler) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : undefined });
    return handler({ url: String(url) });
  };
  return { fetch, calls };
}

/** fetch that never answers until aborted, like a hung ledger. */
function hangingFetch() {
  return (url, init = {}) => new Promise((_, reject) => {
    init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
  });
}

const warnings = [];
const onWarning = (m) => warnings.push(m);

test("default timeout budget is 5000 ms and fail_closed is the default", () => {
  const c = new OnceRail({ apiKey: "k", fetch: async () => jsonResponse(200, {}) });
  assert.equal(c.timeoutMs, 5000);
  assert.equal(c.onUnavailable, "fail_closed");
  assert.throws(() => new OnceRail({ apiKey: "k", timeoutMs: 0 }), /timeoutMs/);
  assert.throws(() => new OnceRail({ apiKey: "k", onUnavailable: "ignore" }), /onUnavailable/);
  assert.throws(() => new OnceRail({ apiKey: "k", mode: "audit" }), /mode/);
});

test("fail_closed (default) throws on 503", async () => {
  const m = recordingFetch(() => jsonResponse(503, { error: "unavailable", message: "ledger down" }));
  const c = new OnceRail({ apiKey: "k", fetch: m.fetch });
  await assert.rejects(() => c.check(input), (err) => {
    assert.ok(err instanceof OnceRailError);
    assert.ok(err instanceof OnceRailUnavailableError);
    assert.equal(err.status, 503);
    assert.equal(err.reason, "http_5xx");
    return true;
  });
  await assert.rejects(() => c.runOnce(input, () => "re_1"), /ledger down/);
});

test("fail_closed (default) throws on timeout and on connection error", async () => {
  const c = new OnceRail({ apiKey: "k", fetch: hangingFetch(), timeoutMs: 30 });
  await assert.rejects(() => c.check(input), (err) => err instanceof OnceRailUnavailableError && err.reason === "timeout");
  const d = new OnceRail({ apiKey: "k", fetch: async () => { throw new TypeError("fetch failed"); } });
  await assert.rejects(() => d.check(input), (err) => err instanceof OnceRailUnavailableError && err.reason === "connection_error");
});

test("fail_open returns bypassed_fail_open on 503 and logs a warning", async () => {
  warnings.length = 0;
  const m = recordingFetch(() => jsonResponse(503, { error: "unavailable", message: "ledger down" }));
  const c = new OnceRail({ apiKey: "k", fetch: m.fetch, onUnavailable: "fail_open", onWarning });
  const res = await c.check(input);
  assert.equal(res.status, "bypassed_fail_open");
  assert.equal(res.bypassed, true);
  assert.match(res.reason, /http_503/);
  assert.equal(res.http_status, 503);
  assert.equal(isBypassedFailOpen(res), true);
  assert.equal(warnings.length, 1);
});

test("fail_open returns bypassed_fail_open on timeout and connection error", async () => {
  const c = new OnceRail({ apiKey: "k", fetch: hangingFetch(), timeoutMs: 30, onUnavailable: "fail_open", onWarning });
  const res = await c.check(input);
  assert.equal(res.status, "bypassed_fail_open");
  assert.equal(res.bypassed, true);
  assert.match(res.reason, /^timeout/);
  const d = new OnceRail({ apiKey: "k", fetch: async () => { throw new TypeError("fetch failed"); }, onUnavailable: "fail_open", onWarning });
  const res2 = await d.check(input);
  assert.equal(res2.status, "bypassed_fail_open");
  assert.match(res2.reason, /^connection_error/);
});

for (const status of [401, 403, 409]) {
  test(`fail_open still throws on ${status}`, async () => {
    const m = recordingFetch(() => jsonResponse(status, { error: "rejected", message: `rejected ${status}` }));
    const c = new OnceRail({ apiKey: "k", fetch: m.fetch, onUnavailable: "fail_open", onWarning });
    await assert.rejects(() => c.check(input), (err) => err instanceof OnceRailError && err.status === status && !(err instanceof OnceRailUnavailableError));
    let ran = false;
    await assert.rejects(() => c.runOnce(input, () => { ran = true; return "x"; }), (err) => err.status === status);
    assert.equal(ran, false);
  });
}

test("fail_open does not bypass 5xx on commit, claim or other non-check calls", async () => {
  const m = recordingFetch(() => jsonResponse(502, { message: "bad gateway" }));
  const c = new OnceRail({ apiKey: "k", fetch: m.fetch, onUnavailable: "fail_open", onWarning });
  await assert.rejects(() => c.commit("act_1", { commitToken: "t", payloadHash: "h", outcome: "succeeded", providerReceiptId: "r" }), (err) => err.status === 502);
  await assert.rejects(() => c.claim("act_1", { payloadHash: "h" }), (err) => err.status === 502);
});

test("runOnce with fail_open runs the side effect unrecorded when the ledger is down", async () => {
  const m = recordingFetch(() => jsonResponse(500, { message: "boom" }));
  const c = new OnceRail({ apiKey: "k", fetch: m.fetch, onUnavailable: "fail_open", onWarning });
  let ctxSeen;
  const out = await c.runOnce(input, (ctx) => { ctxSeen = ctx; return { id: "crm_1" }; });
  assert.equal(out.status, "executed");
  assert.equal(out.executed, true);
  assert.equal(out.bypassed, true);
  assert.equal(out.providerReceiptId, "crm_1");
  assert.equal(ctxSeen.commitToken, null);
  assert.equal(m.calls.length, 1, "no commit is attempted without a lock");
});

test("mode shadow is sent in the request payload (client default and per-call override)", async () => {
  const m = recordingFetch(() => jsonResponse(200, { status: "proceed", action_id: "a", commit_token: "t", payload_hash: "h" }));
  const plain = new OnceRail({ apiKey: "k", fetch: m.fetch });
  await plain.check(input);
  assert.equal("mode" in m.calls[0].body, false, "mode is not sent unless set");
  const shadow = new OnceRail({ apiKey: "k", fetch: m.fetch, mode: "shadow" });
  await shadow.check(input);
  assert.equal(m.calls[1].body.mode, "shadow");
  await shadow.check({ ...input, mode: "enforce" });
  assert.equal(m.calls[2].body.mode, "enforce");
  await plain.check({ ...input, mode: "shadow" });
  assert.equal(m.calls[3].body.mode, "shadow");
  await assert.rejects(() => plain.check({ ...input, mode: "audit" }), /mode/);
});

test("shadow mode allows execution when the server returns shadow_allowed without a commit token", async () => {
  const m = recordingFetch(() => jsonResponse(200, {
    status: "shadow_allowed", decision: "shadow_allowed", shadow: true, would_be_status: "awaiting_approval",
    action_id: "act_s", payload_hash: "h", receipt_url: "https://oncerail.com/receipts/tok_s",
  }));
  const c = new OnceRail({ apiKey: "k", fetch: m.fetch, mode: "shadow" });
  let ran = 0;
  const out = await c.runOnce(input, () => { ran++; return "crm_2"; }, { mode: "shadow" });
  assert.equal(ran, 1);
  assert.equal(out.status, "executed");
  assert.equal(out.shadow, true);
  assert.equal(out.commit, null);
  assert.equal(out.receiptUrl, "https://oncerail.com/receipts/tok_s");
  assert.equal(m.calls[0].body.mode, "shadow");
  assert.equal(m.calls.some((call) => call.url.endsWith("/claim")), true);
});

test("shadow mode executes even if the server reports the would-be denied or awaiting_approval status with shadow: true", async () => {
  for (const status of ["denied", "awaiting_approval"]) {
    const m = recordingFetch(() => jsonResponse(200, { status, shadow: true, decision: "shadow_allowed", action_id: "act_d", payload_hash: "h" }));
    const c = new OnceRail({ apiKey: "k", fetch: m.fetch });
    let ran = 0;
    const out = await c.runOnce(input, () => { ran++; return "ok_1"; }, { mode: "shadow" });
    assert.equal(ran, 1, status);
    assert.equal(out.status, "executed");
    assert.equal(out.shadow, true);
  }
});

test("shadow mode with a commit token commits normally, and duplicates are still not re-executed", async () => {
  const m = recordingFetch(({ url }) => url.endsWith("/check")
    ? jsonResponse(200, { status: "proceed", shadow: true, action_id: "act_c", commit_token: "oct_c", payload_hash: "h" })
    : jsonResponse(200, { action_id: "act_c", status: "committed", rollback_token: "ort_c" }));
  const c = new OnceRail({ apiKey: "k", fetch: m.fetch, mode: "shadow" });
  const out = await c.runOnce(input, () => "re_9");
  assert.equal(out.status, "executed");
  assert.equal(out.shadow, true);
  assert.equal(out.rollbackToken, "ort_c");
  assert.deepEqual(m.calls.map((x) => x.url.split("/v1")[1]), ["/actions/check", "/actions/act_c/commit"]);

  const d = recordingFetch(() => jsonResponse(200, { status: "duplicate", shadow: true, action_id: "act_c", payload_hash: "h", provider_receipt_id: "re_9", original_timestamp: "t", action_status: "committed" }));
  const c2 = new OnceRail({ apiKey: "k", fetch: d.fetch, mode: "shadow" });
  let ran = 0;
  const dup = await c2.runOnce(input, () => { ran++; return "x"; });
  assert.equal(ran, 0);
  assert.equal(dup.status, "duplicate");
});

test("enforce mode still blocks denied and awaiting_approval", async () => {
  const m = recordingFetch(() => jsonResponse(200, { status: "denied", action_id: "a", payload_hash: "h" }));
  const c = new OnceRail({ apiKey: "k", fetch: m.fetch, mode: "enforce" });
  const out = await c.runOnce(input, () => "x");
  assert.equal(out.status, "denied");
  assert.equal(m.calls[0].body.mode, "enforce");
});

test("receipt_url from the API is exposed as receipt_url and receiptUrl", async () => {
  const m = recordingFetch(({ url }) => url.endsWith("/check")
    ? jsonResponse(200, { status: "proceed", action_id: "act_r", payload_hash: "h", receipt_url: "https://oncerail.com/receipts/tok_r" })
    : url.endsWith("/claim")
      ? jsonResponse(200, { status: "proceed", action_id: "act_r", commit_token: "oct_r", payload_hash: "h" })
    : url.endsWith("/commit")
      ? jsonResponse(200, { action_id: "act_r", status: "committed", receipt_url: "https://oncerail.com/receipts/tok_r" })
      : jsonResponse(200, { action_id: "act_r", status: "committed", receipt_url: "https://oncerail.com/receipts/tok_r", audit_events: [] }));
  const c = new OnceRail({ apiKey: "k", fetch: m.fetch });
  const check = await c.check(input);
  assert.equal(check.receipt_url, "https://oncerail.com/receipts/tok_r");
  assert.equal(check.receiptUrl, "https://oncerail.com/receipts/tok_r");
  const got = await c.getAction("act_r");
  assert.equal(got.receiptUrl, "https://oncerail.com/receipts/tok_r");
  const out = await c.runOnce(input, () => "re_1");
  assert.equal(out.receiptUrl, "https://oncerail.com/receipts/tok_r");
});
