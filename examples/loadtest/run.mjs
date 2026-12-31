#!/usr/bin/env node
/**
 * OnceRail production load test.
 *
 * Environment:
 *   ONCERAIL_ORIGIN          default https://oncerail.com
 *   ONCERAIL_AGENT_KEY       optional existing agent key
 *   ONCERAIL_APPROVER_KEY    optional existing approver key
 *   ONCERAIL_LOADTEST_OUT    default results.json next to this script
 *
 * The script sends User-Agent: oncerail-loadtest.
 * It stays inside the write rate limit reported by the API and stops a
 * concurrency step when that limit or another error appears.
 */

import { writeFileSync } from "node:fs";

const origin = (process.env.ONCERAIL_ORIGIN || "https://oncerail.com").replace(/\/$/, "");
const outPath = process.env.ONCERAIL_LOADTEST_OUT || new URL("./results.json", import.meta.url).pathname;
const userAgent = "oncerail-loadtest";

const latencies = {
  check: [],
  claim: [],
  commit: [],
  replay: [],
};

let writes = 0;
let errors = 0;
let rateLimited = 0;

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function summarize(values) {
  return {
    count: values.length,
    p50_ms: percentile(values, 50),
    p95_ms: percentile(values, 95),
    p99_ms: percentile(values, 99),
  };
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

class Client {
  constructor(agentKey) {
    this.agentKey = agentKey;
    this.writeRemaining = 60;
    this.writeResetMs = Date.now() + 60_000;
    this.writeChain = Promise.resolve();
  }

  noteLimit(response) {
    const remaining = Number(response.headers.get("ratelimit-remaining"));
    const reset = Number(response.headers.get("ratelimit-reset"));
    if (Number.isFinite(remaining)) this.writeRemaining = remaining;
    if (Number.isFinite(reset) && reset > 0) this.writeResetMs = reset * 1000;
  }

  async waitForWriteSlot() {
    const previous = this.writeChain;
    let release;
    this.writeChain = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      if (this.writeRemaining > 2) {
        this.writeRemaining -= 1;
        return;
      }
      const waitMs = Math.max(250, this.writeResetMs - Date.now() + 250);
      await sleep(waitMs);
      this.writeRemaining = 59;
    } finally {
      release();
    }
  }

  async request(method, path, body, bucket) {
    if (method !== "GET") await this.waitForWriteSlot();
    const started = Date.now();
    const response = await fetch(origin + path, {
      method,
      headers: {
        authorization: `Bearer ${this.agentKey}`,
        "content-type": "application/json",
        "user-agent": userAgent,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const elapsed = Date.now() - started;
    if (method !== "GET") {
      writes += 1;
      this.noteLimit(response);
    }
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }
    if (bucket) latencies[bucket].push(elapsed);
    if (response.status === 429) rateLimited += 1;
    const expectedConflict =
      response.status === 409 &&
      (json?.error === "already_claimed" ||
        json?.error === "already_committed" ||
        json?.error === "invalid_state" ||
        json?.duplicate === true);
    if (!response.ok && !expectedConflict) errors += 1;
    return { status: response.status, body: json, elapsed };
  }
}

async function mintWorkspace() {
  if (process.env.ONCERAIL_AGENT_KEY && process.env.ONCERAIL_APPROVER_KEY) {
    return {
      agent_key: process.env.ONCERAIL_AGENT_KEY,
      approver_key: process.env.ONCERAIL_APPROVER_KEY,
    };
  }
  const response = await fetch(origin + "/v1/sandbox/session", {
    method: "POST",
    headers: { "user-agent": userAgent, "content-type": "application/json" },
  });
  const body = await response.json();
  if (response.status !== 201 || !body.agent_key || !body.approver_key) {
    throw new Error(`sandbox session failed: ${response.status}`);
  }
  return body;
}

async function nameWorkspace(approverKey) {
  const response = await fetch(origin + "/v1/workspace", {
    method: "PATCH",
    headers: {
      authorization: `Bearer ${approverKey}`,
      "content-type": "application/json",
      "user-agent": userAgent,
    },
    body: JSON.stringify({ name: "oncerail-loadtest" }),
  });
  if (!response.ok) throw new Error(`workspace name failed: ${response.status}`);
}

function checkBody(key) {
  return {
    idempotency_key: key,
    agent_id: "oncerail-loadtest",
    action_type: "email.send",
    target_ref: key,
    summary: "Load test send",
    metadata: { amount: 0, recipient_count: 1, currency: "USD" },
  };
}

async function fullFlow(client, key) {
  const checked = await client.request("POST", "/v1/actions/check", checkBody(key), "check");
  if (checked.status !== 200 || checked.body?.status !== "proceed" || !checked.body?.action_id) {
    return { ok: false, stage: "check", status: checked.status, error: checked.body?.error || checked.body?.status };
  }
  const claimed = await client.request(
    "POST",
    `/v1/actions/${checked.body.action_id}/claim`,
    { payload_hash: checked.body.payload_hash },
    "claim",
  );
  if (claimed.status !== 200 || !claimed.body?.commit_token) {
    return { ok: false, stage: "claim", status: claimed.status, error: claimed.body?.error || claimed.body?.status };
  }
  const receipt = `msg_${key}`;
  const committed = await client.request(
    "POST",
    `/v1/actions/${checked.body.action_id}/commit`,
    {
      commit_token: claimed.body.commit_token,
      payload_hash: checked.body.payload_hash,
      outcome: "succeeded",
      provider_receipt_id: receipt,
    },
    "commit",
  );
  if (committed.status !== 200 || committed.body?.status !== "committed") {
    return { ok: false, stage: "commit", status: committed.status, error: committed.body?.error || committed.body?.status };
  }
  return {
    ok: true,
    action_id: checked.body.action_id,
    payload_hash: checked.body.payload_hash,
    commit_token: claimed.body.commit_token,
    provider_receipt_id: committed.body.provider_receipt_id,
  };
}

async function mapPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function run() {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => run()));
  return results;
}

async function runConcurrencyStep(client, concurrency, actions) {
  const keys = Array.from({ length: actions }, (_, index) => `lt_flow_${concurrency}_${Date.now()}_${index}`);
  const started = Date.now();
  const beforeErrors = errors;
  const beforeLimited = rateLimited;
  const results = await mapPool(keys, concurrency, (key) => fullFlow(client, key));
  const elapsedMs = Date.now() - started;
  const succeeded = results.filter((item) => item.ok).length;
  const failed = results.length - succeeded;
  return {
    concurrency,
    actions: results.length,
    succeeded,
    failed,
    errors: errors - beforeErrors,
    rate_limited: rateLimited - beforeLimited,
    elapsed_ms: elapsedMs,
    actions_per_sec: elapsedMs > 0 ? Number((succeeded / (elapsedMs / 1000)).toFixed(3)) : 0,
    clean: failed === 0 && rateLimited === beforeLimited,
    samples: results.filter((item) => item.ok),
  };
}

async function retryStorm(client, agents, keys) {
  const outcomes = [];
  for (const key of keys) {
    const attempts = await Promise.all(
      Array.from({ length: agents }, async () => {
        let last = null;
        for (let retry = 0; retry < 3; retry += 1) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), retry === 0 ? 1 : 8000);
          try {
            await client.waitForWriteSlot();
            const started = Date.now();
            const response = await fetch(origin + "/v1/actions/check", {
              method: "POST",
              headers: {
                authorization: `Bearer ${client.agentKey}`,
                "content-type": "application/json",
                "user-agent": userAgent,
              },
              body: JSON.stringify(checkBody(key)),
              signal: controller.signal,
            });
            clearTimeout(timer);
            client.noteLimit(response);
            writes += 1;
            latencies.check.push(Date.now() - started);
            const body = await response.json();
            if (response.status === 429) rateLimited += 1;
            if (!response.ok && response.status !== 409) errors += 1;
            last = { status: response.status, body };
            if (response.ok) break;
          } catch {
            clearTimeout(timer);
            last = { status: 0, body: { error: "timeout" } };
          }
        }
        return last;
      }),
    );
    const actionIds = [...new Set(attempts.map((item) => item?.body?.action_id).filter(Boolean))];
    const winner = attempts.find(
      (item) => item?.body?.action_id && item.body.payload_hash && (item.body.status === "proceed" || item.body.status === "duplicate"),
    );
    let claims = 0;
    let commits = 0;
    let receipt = null;
    if (winner) {
      const claimResults = await Promise.all(
        Array.from({ length: agents }, () =>
          client.request("POST", `/v1/actions/${winner.body.action_id}/claim`, {
            payload_hash: winner.body.payload_hash,
          }, "claim"),
        ),
      );
      const claimed = claimResults.filter((item) => item.status === 200 && item.body?.commit_token);
      claims = claimed.length;
      if (claimed[0]) {
        const commitResults = await Promise.all(
          Array.from({ length: agents }, (_, index) =>
            client.request(
              "POST",
              `/v1/actions/${winner.body.action_id}/commit`,
              {
                commit_token: claimed[0].body.commit_token,
                payload_hash: winner.body.payload_hash,
                outcome: "succeeded",
                provider_receipt_id: `msg_${key}`,
              },
              "commit",
            ),
          ),
        );
        const committed = commitResults.filter((item) => item.status === 200 && item.body?.provider_receipt_id === `msg_${key}`);
        commits = committed.length;
        receipt = committed[0]?.body?.provider_receipt_id ?? null;
      }
    }
    outcomes.push({
      key,
      distinct_action_ids: actionIds.length,
      successful_claims: claims,
      successful_commits: commits,
      receipt,
      clean: actionIds.length === 1 && claims === 1 && Boolean(receipt),
    });
  }
  return outcomes;
}

async function replayCommits(client, samples) {
  const replays = [];
  for (const sample of samples) {
    const replay = await client.request(
      "POST",
      `/v1/actions/${sample.action_id}/commit`,
      {
        commit_token: sample.commit_token,
        payload_hash: sample.payload_hash,
        outcome: "succeeded",
        provider_receipt_id: sample.provider_receipt_id,
      },
      "replay",
    );
    replays.push({
      ok:
        replay.status === 200 &&
        replay.body?.duplicate === true &&
        replay.body?.provider_receipt_id === sample.provider_receipt_id,
      status: replay.status,
      duplicate: replay.body?.duplicate === true,
      same_receipt: replay.body?.provider_receipt_id === sample.provider_receipt_id,
    });
  }
  return replays;
}

const startedAt = new Date().toISOString();
const minted = await mintWorkspace();
await nameWorkspace(minted.approver_key);
const client = new Client(minted.agent_key);

const concurrencyPlan = [
  { concurrency: 1, actions: 8 },
  { concurrency: 2, actions: 8 },
  { concurrency: 5, actions: 10 },
  { concurrency: 10, actions: 10 },
  { concurrency: 20, actions: 20 },
  { concurrency: 50, actions: 50 },
  { concurrency: 100, actions: 50 },
  { concurrency: 200, actions: 50 },
];

const concurrency = [];
let maxCleanConcurrency = 0;
const replaySamples = [];
for (const step of concurrencyPlan) {
  if (client.writeRemaining < step.actions * 3 + 2) {
    const waitMs = Math.max(250, client.writeResetMs - Date.now() + 250);
    await sleep(waitMs);
    client.writeRemaining = 60;
  }
  const result = await runConcurrencyStep(client, step.concurrency, step.actions);
  concurrency.push({
    concurrency: result.concurrency,
    actions: result.actions,
    succeeded: result.succeeded,
    failed: result.failed,
    rate_limited: result.rate_limited,
    elapsed_ms: result.elapsed_ms,
    actions_per_sec: result.actions_per_sec,
    clean: result.clean,
  });
  if (!result.clean) break;
  maxCleanConcurrency = step.concurrency;
  replaySamples.push(...result.samples.slice(0, 3));
}

const stormAgents = Math.max(1, Math.min(10, maxCleanConcurrency || 1));
const storm = await retryStorm(client, stormAgents, [
  `lt_storm_${Date.now()}_a`,
  `lt_storm_${Date.now()}_b`,
  `lt_storm_${Date.now()}_c`,
]);

const replays = await replayCommits(client, replaySamples);
const duplicateExecutions = storm.filter((item) => item.successful_claims > 1 || item.distinct_action_ids > 1).length;
const finishedAt = new Date().toISOString();

const report = {
  started_at: startedAt,
  finished_at: finishedAt,
  origin,
  user_agent: userAgent,
  workspace_name: "oncerail-loadtest",
  max_clean_concurrency: maxCleanConcurrency,
  writes,
  errors,
  rate_limited: rateLimited,
  duplicate_executions: duplicateExecutions,
  latency: {
    check: summarize(latencies.check),
    claim: summarize(latencies.claim),
    commit: summarize(latencies.commit),
    replay: summarize(latencies.replay),
  },
  concurrency,
  retry_storm: {
    agents: stormAgents,
    keys: storm.length,
    clean_keys: storm.filter((item) => item.clean).length,
    results: storm.map((item) => ({
      distinct_action_ids: item.distinct_action_ids,
      successful_claims: item.successful_claims,
      receipt_recorded: Boolean(item.receipt),
      clean: item.clean,
    })),
  },
  replay: {
    attempts: replays.length,
    original_receipt: replays.filter((item) => item.ok).length,
  },
};

writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report, null, 2));
if (maxCleanConcurrency < 1 || duplicateExecutions > 0 || replays.some((item) => !item.ok) || storm.some((item) => !item.clean)) {
  process.exitCode = 1;
}
