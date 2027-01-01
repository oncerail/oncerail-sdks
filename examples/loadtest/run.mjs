#!/usr/bin/env node
/**
 * OnceRail load and contention test. Node 18 or newer, no dependencies.
 *
 *   node examples/loadtest/run.mjs
 *   node examples/loadtest/run.mjs --actions 200 --concurrency 8 --storm-actions 2 --storm-agents 20
 *   node examples/loadtest/run.mjs --help
 *
 * Environment:
 *   ONCERAIL_ORIGIN          default https://oncerail.com
 *   ONCERAIL_AGENT_KEY       optional; a sandbox workspace is created when unset
 *   ONCERAIL_APPROVER_KEY    optional; used to name the workspace
 *   ONCERAIL_LOADTEST_OUT    default results.json next to this script
 */

import { writeFileSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";

const userAgent = "oncerail-loadtest";
const REQUEST_TIMEOUT_MS = 30000;
const MAX_ATTEMPTS = 8;

const HELP = `OnceRail load and contention test

Usage: node examples/loadtest/run.mjs [options]

  --actions N          independent actions in the load stage (default 50)
  --concurrency N      actions in flight at once (default 8)
  --storm-actions N    actions in the contention storm (default 2)
  --storm-agents N     agents racing for each storm action (default 20)
  --replays N          committed actions to replay (default 20)
  --skip-load          run only the storm and replays
  --skip-storm         run only the load stage and replays
  --large              allow runs above 1,000 actions or 5,000 storm requests
  --out FILE           where to write the JSON results
  --help               show this help

Environment: ONCERAIL_ORIGIN (default https://oncerail.com), ONCERAIL_AGENT_KEY,
ONCERAIL_APPROVER_KEY, ONCERAIL_LOADTEST_OUT.
`;

function parseArgs(argv) {
  const opts = {
    actions: 50,
    concurrency: 8,
    stormActions: 2,
    stormAgents: 20,
    replays: 20,
    skipLoad: false,
    skipStorm: false,
    large: false,
    out: process.env.ONCERAIL_LOADTEST_OUT || fileURLToPath(new URL("./results.json", import.meta.url)),
    help: false,
  };
  const numbers = {
    "--actions": "actions",
    "--concurrency": "concurrency",
    "--storm-actions": "stormActions",
    "--storm-agents": "stormAgents",
    "--replays": "replays",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (numbers[arg]) {
      const value = Number(argv[i + 1]);
      if (!Number.isInteger(value) || value < 0) throw new Error(`${arg} needs a whole number`);
      opts[numbers[arg]] = value;
      i += 1;
    } else if (arg === "--skip-load") opts.skipLoad = true;
    else if (arg === "--skip-storm") opts.skipStorm = true;
    else if (arg === "--large") opts.large = true;
    else if (arg === "--out") {
      opts.out = argv[i + 1];
      i += 1;
    } else if (arg === "--help" || arg === "-h") opts.help = true;
    else throw new Error(`unknown option ${arg}`);
  }
  if (opts.skipLoad) opts.actions = 0;
  if (opts.skipStorm) {
    opts.stormActions = 0;
    opts.stormAgents = 0;
  }
  if (opts.concurrency < 1) opts.concurrency = 1;
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  process.stdout.write(HELP);
  process.exit(0);
}

const stormRequests = opts.stormActions * opts.stormAgents * 2;
if (!opts.large && (opts.actions > 1000 || stormRequests > 5000)) {
  console.error(
    `This run asks for ${opts.actions} actions and about ${stormRequests} storm requests. ` +
      "Runs above 1,000 actions or 5,000 storm requests need --large. " +
      "The public sandbox is rate limited, so large runs belong on your own workspace or plan.",
  );
  process.exit(2);
}

const origin = (process.env.ONCERAIL_ORIGIN || "https://oncerail.com").replace(/\/+$/, "");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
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

const latencies = { check: [], claim: [], commit: [], replay: [] };
const retries = { rate_limited_429: 0, retryable_503: 0, network_or_timeout: 0 };
const statusCounts = {};
let requests = 0;

function countStatus(method, path, status) {
  const route = path.split("?")[0].replace(/act_[a-f0-9]+/, ":id");
  const key = `${status} ${method} ${route}`;
  statusCounts[key] = (statusCounts[key] || 0) + 1;
}

async function requestOnce(key, method, path, body) {
  const started = Date.now();
  requests += 1;
  try {
    const response = await fetch(origin + path, {
      method,
      headers: {
        authorization: key ? `Bearer ${key}` : undefined,
        "content-type": "application/json",
        "user-agent": userAgent,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    countStatus(method, path, response.status);
    const retryAfter = Number(response.headers.get("retry-after") || "0");
    return { status: response.status, body: json, ms: Date.now() - started, retryAfter };
  } catch (error) {
    countStatus(method, path, error?.name === "TimeoutError" ? "timeout" : "network");
    return { status: 0, body: null, ms: Date.now() - started, retryAfter: 0 };
  }
}

function isRetryable503(res) {
  return res.status === 503 && (res.body?.error === "retryable" || res.body?.retryable === true || res.body == null);
}

/**
 * Sends a request and retries 429, retryable 503, and lost connections with backoff.
 * Every call this script makes is safe to repeat: check is keyed by idempotency_key,
 * and claim and commit are bound to one action.
 */
async function request(key, method, path, body, { retryNetwork = true } = {}) {
  let last = null;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    last = await requestOnce(key, method, path, body);
    const limited = last.status === 429;
    const busy = isRetryable503(last);
    const lost = last.status === 0 && retryNetwork;
    if (!limited && !busy && !lost) return last;
    if (limited) retries.rate_limited_429 += 1;
    else if (busy) retries.retryable_503 += 1;
    else retries.network_or_timeout += 1;
    if (attempt === MAX_ATTEMPTS - 1) break;
    const backoff = Math.min(10000, 500 * 2 ** attempt) + Math.floor(Math.random() * 250);
    const waitMs = last.retryAfter > 0 ? Math.max(last.retryAfter * 1000, 250) : backoff;
    if (limited) {
      const reset = Math.ceil(waitMs / 1000);
      if (retries.rate_limited_429 <= 3 || retries.rate_limited_429 % 50 === 0) {
        console.error(`rate limited (429), waiting ${reset}s before retrying`);
      }
    }
    await sleep(waitMs);
  }
  return last;
}

function checkBody(key, agentId = "oncerail-loadtest") {
  return {
    idempotency_key: key,
    agent_id: agentId,
    action_type: "email.send",
    target_ref: key,
    summary: "Load test send",
    metadata: { amount: 0, recipient_count: 1, currency: "USD" },
  };
}

async function mintWorkspace() {
  if (process.env.ONCERAIL_AGENT_KEY) {
    return {
      agent_key: process.env.ONCERAIL_AGENT_KEY,
      approver_key: process.env.ONCERAIL_APPROVER_KEY || null,
      created: false,
    };
  }
  const res = await request(null, "POST", "/v1/sandbox/session");
  if (res.status !== 201 || !res.body?.agent_key) {
    throw new Error(`could not create a sandbox workspace: HTTP ${res.status}`);
  }
  return { agent_key: res.body.agent_key, approver_key: res.body.approver_key || null, created: true };
}

async function nameWorkspace(approverKey) {
  if (!approverKey) return;
  try {
    await fetch(origin + "/v1/workspace", {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${approverKey}`,
        "content-type": "application/json",
        "user-agent": userAgent,
      },
      body: JSON.stringify({ name: "oncerail-loadtest" }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    // Naming the workspace is optional.
  }
}

async function mapPool(total, limit, fn) {
  let next = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, total)) }, async () => {
    while (next < total) {
      const index = next;
      next += 1;
      await fn(index);
    }
  });
  await Promise.all(runners);
}

function startCanary(key) {
  const samples = [];
  let stopped = false;
  const worker = new Worker(new URL("./canary-worker.mjs", import.meta.url), {
    workerData: { origin, key, intervalMs: 5000, timeoutMs: REQUEST_TIMEOUT_MS },
  });
  worker.on("message", (sample) => samples.push(sample));
  worker.on("error", (error) => console.error(`canary worker: ${error.message}`));
  return {
    samples,
    async stop() {
      if (stopped) return;
      stopped = true;
      worker.postMessage("stop");
      await worker.terminate();
    },
  };
}

function noteFailure(failures, step, res) {
  const code = res?.body?.error || res?.body?.status || "";
  const key = `${step} ${res?.status ?? "none"} ${code}`.trim();
  failures[key] = (failures[key] || 0) + 1;
}

async function readAction(agentKey, actionId) {
  return request(agentKey, "GET", `/v1/actions/${actionId}`);
}

function commitEvents(stored) {
  const events = Array.isArray(stored?.body?.audit_events) ? stored.body.audit_events : null;
  if (!events) return null;
  return events.filter((event) => event.event_type === "action.committed" || event.event_type === "action.commit").length;
}

/** check, claim, commit for one independent action. */
async function runFlow(agentKey, key, failures) {
  const receipt = `msg_${key}`;
  const checked = await request(agentKey, "POST", "/v1/actions/check", checkBody(key));
  latencies.check.push(checked.ms);
  if (checked.status !== 200 || !checked.body?.action_id || !checked.body?.payload_hash) {
    noteFailure(failures, "check", checked);
    return null;
  }
  const actionId = checked.body.action_id;
  const payloadHash = checked.body.payload_hash;

  let commitToken = null;
  if (checked.body.status === "duplicate") {
    // A retried check after the action already finished returns the stored result.
    const stored = await readAction(agentKey, actionId);
    if (stored.body?.status === "committed" && stored.body?.provider_receipt_id === receipt) {
      return { action_id: actionId, payload_hash: payloadHash, commit_token: null, provider_receipt_id: receipt };
    }
  }

  for (let attempt = 0; attempt < 3 && !commitToken; attempt += 1) {
    const claimed = await request(
      agentKey,
      "POST",
      `/v1/actions/${actionId}/claim`,
      { payload_hash: payloadHash, claim_ttl_seconds: 3600 },
      { retryNetwork: false },
    );
    latencies.claim.push(claimed.ms);
    if (claimed.status === 200 && claimed.body?.commit_token) {
      commitToken = claimed.body.commit_token;
      break;
    }
    if (claimed.status === 0) {
      // The claim may have landed even though the response was lost. Only retry while it is still unclaimed.
      retries.network_or_timeout += 1;
      const stored = await readAction(agentKey, actionId);
      if (stored.body?.status === "committed" && stored.body?.provider_receipt_id === receipt) {
        return { action_id: actionId, payload_hash: payloadHash, commit_token: null, provider_receipt_id: receipt };
      }
      if (stored.status === 200 && (stored.body?.status === "locked" || stored.body?.status === "approved")) {
        await sleep(500 * (attempt + 1));
        continue;
      }
    }
    const stored = await readAction(agentKey, actionId);
    if (stored.body?.status === "committed" && stored.body?.provider_receipt_id === receipt) {
      return { action_id: actionId, payload_hash: payloadHash, commit_token: null, provider_receipt_id: receipt };
    }
    noteFailure(failures, "claim", claimed);
    return null;
  }
  if (!commitToken) {
    noteFailure(failures, "claim", { status: 0 });
    return null;
  }

  const committed = await request(agentKey, "POST", `/v1/actions/${actionId}/commit`, {
    commit_token: commitToken,
    payload_hash: payloadHash,
    outcome: "succeeded",
    provider_receipt_id: receipt,
  });
  latencies.commit.push(committed.ms);
  let ok =
    committed.status === 200 &&
    committed.body?.status === "committed" &&
    (committed.body?.provider_receipt_id ?? receipt) === receipt;
  if (!ok) {
    const stored = await readAction(agentKey, actionId);
    ok = stored.status === 200 && stored.body?.status === "committed" && stored.body?.provider_receipt_id === receipt;
  }
  if (!ok) {
    noteFailure(failures, "commit", committed);
    return null;
  }
  return { action_id: actionId, payload_hash: payloadHash, commit_token: commitToken, provider_receipt_id: receipt };
}

async function runLoad(agentKey) {
  const runId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const failures = {};
  const done = [];
  let committed = 0;
  let failed = 0;
  const started = Date.now();
  await mapPool(opts.actions, opts.concurrency, async (i) => {
    const result = await runFlow(agentKey, `lt_${runId}_${i}`, failures);
    if (result) {
      committed += 1;
      done.push(result);
    } else {
      failed += 1;
    }
    const finished = committed + failed;
    if (opts.actions >= 1000 && finished % 1000 === 0) {
      console.error(`load progress ${finished}/${opts.actions} committed=${committed} failed=${failed}`);
    }
  });
  const elapsedMs = Date.now() - started;
  return {
    samples: done,
    summary: {
      actions_requested: opts.actions,
      committed,
      failed,
      concurrency: opts.concurrency,
      elapsed_ms: elapsedMs,
      actions_per_sec: elapsedMs > 0 ? Number((committed / (elapsedMs / 1000)).toFixed(3)) : 0,
      failures,
      latency: {
        check: summarize(latencies.check),
        claim: summarize(latencies.claim),
        commit: summarize(latencies.commit),
      },
    },
  };
}

/** N agents race to check, claim and commit the same action. Exactly one should win. */
async function stormRound(agentKey, key) {
  const agents = opts.stormAgents;
  const checks = await Promise.all(
    Array.from({ length: agents }, () => request(agentKey, "POST", "/v1/actions/check", checkBody(key))),
  );
  const ids = new Set();
  for (const item of checks) if (item.body?.action_id) ids.add(item.body.action_id);
  const winner = checks.find((item) => item.status === 200 && item.body?.action_id && item.body?.payload_hash);
  const row = {
    key,
    action_id: winner?.body?.action_id ?? null,
    distinct_action_ids: ids.size,
    checks_answered: checks.filter((item) => item.status === 200).length,
    successful_claims: 0,
    refused_claims: 0,
    ledger_status: null,
    ledger_receipt: null,
    commit_events: null,
    replay: null,
  };
  if (!winner) return row;

  const actionId = winner.body.action_id;
  const payloadHash = winner.body.payload_hash;
  const claims = await Promise.all(
    Array.from({ length: agents }, () =>
      request(agentKey, "POST", `/v1/actions/${actionId}/claim`, { payload_hash: payloadHash, claim_ttl_seconds: 3600 }),
    ),
  );
  const claimed = claims.filter((item) => item.status === 200 && item.body?.commit_token);
  row.successful_claims = claimed.length;
  row.refused_claims = claims.filter((item) => item.status === 409).length;

  const receipt = `msg_${key}`;
  let commitToken = claimed[0]?.body?.commit_token ?? null;
  if (!commitToken) {
    // Every claim response was lost or refused. If one claim landed, the ledger shows it as claimed.
    const stored = await readAction(agentKey, actionId);
    if (stored.body?.status === "committed") commitToken = "already-committed";
  }
  if (commitToken && commitToken !== "already-committed") {
    await request(agentKey, "POST", `/v1/actions/${actionId}/commit`, {
      commit_token: commitToken,
      payload_hash: payloadHash,
      outcome: "succeeded",
      provider_receipt_id: receipt,
    });
    row.replay = { action_id: actionId, payload_hash: payloadHash, commit_token: commitToken, provider_receipt_id: receipt };
  }
  const stored = await readAction(agentKey, actionId);
  row.ledger_status = stored.body?.status ?? null;
  row.ledger_receipt = stored.body?.provider_receipt_id ?? null;
  row.commit_events = commitEvents(stored);
  if (!row.replay && row.ledger_status === "committed") {
    row.replay = { action_id: actionId, payload_hash: payloadHash, commit_token: null, provider_receipt_id: receipt };
  }
  return row;
}

function stormRowClean(row) {
  return (
    row.distinct_action_ids === 1 &&
    row.successful_claims === 1 &&
    row.ledger_status === "committed" &&
    row.ledger_receipt === `msg_${row.key}` &&
    (row.commit_events === null || row.commit_events === 1)
  );
}

async function runStorm(agentKey) {
  const runId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const rows = [];
  const started = Date.now();
  for (let i = 0; i < opts.stormActions; i += 1) {
    rows.push(await stormRound(agentKey, `lt_storm_${runId}_${i}`));
    if (opts.stormActions >= 20 && (i + 1) % 10 === 0) console.error(`storm ${i + 1}/${opts.stormActions}`);
  }
  const clean = rows.filter(stormRowClean).length;
  return {
    rows,
    summary: {
      actions: rows.length,
      agents_per_action: opts.stormAgents,
      attempts: rows.length * opts.stormAgents,
      exactly_one_winner: clean,
      duplicates: rows.length - clean,
      refused_claims: rows.reduce((sum, row) => sum + row.refused_claims, 0),
      elapsed_ms: Date.now() - started,
      results: rows.map(({ replay, ...row }) => ({ ...row, clean: stormRowClean({ ...row }) })),
    },
  };
}

async function replayOne(agentKey, sample) {
  const body = {
    payload_hash: sample.payload_hash,
    outcome: "succeeded",
    provider_receipt_id: sample.provider_receipt_id,
  };
  if (sample.commit_token) body.commit_token = sample.commit_token;
  const replay = await request(agentKey, "POST", `/v1/actions/${sample.action_id}/commit`, body);
  latencies.replay.push(replay.ms);
  const stored = await readAction(agentKey, sample.action_id);
  const sameReceipt =
    stored.status === 200 &&
    stored.body?.status === "committed" &&
    stored.body?.provider_receipt_id === sample.provider_receipt_id;
  const commits = commitEvents(stored);
  const ok =
    replay.status === 200 &&
    (replay.body?.provider_receipt_id ?? sample.provider_receipt_id) === sample.provider_receipt_id &&
    sameReceipt &&
    (commits === null || commits === 1);
  return { ok, status: replay.status, duplicate: replay.body?.duplicate === true };
}

/** Reads back every action this run created and counts anything committed twice or left without a receipt. */
async function verifyActions(agentKey, samples) {
  const seenReceipts = new Map();
  let checked = 0;
  let duplicates = 0;
  let notCommitted = 0;
  const problems = [];
  await mapPool(samples.length, Math.min(opts.concurrency, 16), async (i) => {
    const sample = samples[i];
    const stored = await readAction(agentKey, sample.action_id);
    checked += 1;
    if (stored.status !== 200) {
      problems.push({ action_id: sample.action_id, problem: `read returned ${stored.status}` });
      return;
    }
    const receipt = stored.body?.provider_receipt_id ?? null;
    const commits = commitEvents(stored);
    if (stored.body?.status !== "committed") {
      notCommitted += 1;
      problems.push({ action_id: sample.action_id, problem: `status ${stored.body?.status}` });
    } else if (!receipt) {
      duplicates += 1;
      problems.push({ action_id: sample.action_id, problem: "committed without a receipt" });
    } else if (receipt !== sample.provider_receipt_id) {
      duplicates += 1;
      problems.push({ action_id: sample.action_id, problem: "receipt does not match" });
    }
    if (commits !== null && commits > 1) {
      duplicates += 1;
      problems.push({ action_id: sample.action_id, problem: `${commits} commit events` });
    }
    if (receipt) {
      if (seenReceipts.has(receipt) && seenReceipts.get(receipt) !== sample.action_id) {
        duplicates += 1;
        problems.push({ action_id: sample.action_id, problem: "receipt shared with another action" });
      }
      seenReceipts.set(receipt, sample.action_id);
    }
  });
  return { checked, duplicates, not_committed: notCommitted, problems: problems.slice(0, 50) };
}

function fmt(value) {
  return value === null || value === undefined ? "-" : String(value);
}

function printSummary(report) {
  const lines = [];
  lines.push("");
  lines.push(`OnceRail load and contention test against ${report.origin}`);
  if (report.load) {
    const l = report.load;
    lines.push("");
    lines.push(`Load stage: ${l.committed}/${l.actions_requested} committed, ${l.failed} failed, concurrency ${l.concurrency}`);
    lines.push(`  ${l.actions_per_sec} actions/s over ${(l.elapsed_ms / 1000).toFixed(1)} s`);
    lines.push("  endpoint   samples   p50 ms   p95 ms   p99 ms");
    for (const name of ["check", "claim", "commit"]) {
      const s = l.latency[name];
      lines.push(
        `  ${name.padEnd(9)}  ${String(s.count).padStart(7)}   ${fmt(s.p50_ms).padStart(6)}   ${fmt(s.p95_ms).padStart(6)}   ${fmt(s.p99_ms).padStart(6)}`,
      );
    }
  }
  if (report.storm) {
    const s = report.storm;
    lines.push("");
    lines.push(
      `Contention storm: ${s.actions} ${s.actions === 1 ? "action" : "actions"} x ${s.agents_per_action} agents, ${s.exactly_one_winner} with exactly one winner, ${s.duplicates} duplicates`,
    );
  }
  if (report.replay) {
    lines.push("");
    lines.push(`Replay: ${report.replay.original_receipt}/${report.replay.attempts} retries returned the original receipt`);
  }
  if (report.verify) {
    lines.push("");
    lines.push(
      `Read-back: ${report.verify.checked} actions checked, ${report.verify.duplicates} duplicates, ${report.verify.not_committed} not committed`,
    );
  }
  lines.push("");
  lines.push(
    `Totals: ${report.totals.committed} committed, ${report.totals.failed} failed, ${report.totals.duplicates} duplicates`,
  );
  lines.push(
    `Retries: ${report.retries.retryable_503} retryable 503, ${report.retries.rate_limited_429} rate limited (429), ${report.retries.network_or_timeout} network or timeout`,
  );
  if (report.canary.samples > 0) {
    lines.push(
      `Canary: ${report.canary.samples} samples on a worker thread, ${report.canary.errors} errors, check p95 ${fmt(report.canary.check_p95_ms)} ms`,
    );
  }
  lines.push(`Result: ${report.clean ? "clean" : "not clean"}`);
  lines.push(`Written to ${opts.out}`);
  console.log(lines.join("\n"));
}

async function main() {
  const startedAt = new Date().toISOString();
  const workspace = await mintWorkspace();
  if (workspace.created) await nameWorkspace(workspace.approver_key);
  const agentKey = workspace.agent_key;

  const canary = startCanary(agentKey);
  let load = null;
  let storm = null;
  try {
    if (opts.actions > 0) {
      console.error(`load stage: ${opts.actions} actions at concurrency ${opts.concurrency}`);
      load = await runLoad(agentKey);
    }
    if (opts.stormActions > 0 && opts.stormAgents > 0) {
      console.error(`contention storm: ${opts.stormActions} actions x ${opts.stormAgents} agents`);
      storm = await runStorm(agentKey);
    }

    const replayPool = [];
    if (storm) for (const row of storm.rows) if (row.replay) replayPool.push(row.replay);
    if (load) {
      for (const sample of load.samples) {
        if (replayPool.length >= Math.max(opts.replays, storm ? storm.rows.length : 0)) break;
        if (sample.commit_token) replayPool.push(sample);
      }
    }
    const replaySamples = replayPool.slice(0, Math.max(opts.replays, storm ? storm.rows.length : 0));
    const replayResults = [];
    for (const sample of replaySamples) replayResults.push(await replayOne(agentKey, sample));
    const replay = {
      attempts: replayResults.length,
      original_receipt: replayResults.filter((item) => item.ok).length,
      duplicate_flag: replayResults.filter((item) => item.duplicate).length,
      latency: summarize(latencies.replay),
    };

    const toVerify = [];
    if (load) toVerify.push(...load.samples);
    if (storm) {
      for (const row of storm.rows) {
        if (row.action_id) {
          toVerify.push({ action_id: row.action_id, provider_receipt_id: `msg_${row.key}` });
        }
      }
    }
    const verify = await verifyActions(agentKey, toVerify);
    await canary.stop();

    const stormDuplicates = storm ? storm.summary.duplicates : 0;
    const replayFailed = replay.attempts - replay.original_receipt;
    const totals = {
      committed: (load ? load.summary.committed : 0) + (storm ? storm.rows.filter((row) => row.ledger_status === "committed").length : 0),
      failed: (load ? load.summary.failed : 0) + (storm ? storm.rows.filter((row) => row.ledger_status !== "committed").length : 0) + replayFailed,
      duplicates: stormDuplicates + verify.duplicates,
    };
    const canaryErrors = canary.samples.filter((s) => !s.status_ok || s.check_ok === false).length;
    const report = {
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      origin,
      workspace_created: workspace.created,
      options: {
        actions: opts.actions,
        concurrency: opts.concurrency,
        storm_actions: opts.stormActions,
        storm_agents: opts.stormAgents,
        replays: opts.replays,
      },
      load: load ? load.summary : null,
      storm: storm ? storm.summary : null,
      replay,
      verify,
      totals,
      retries,
      requests,
      status_counts: statusCounts,
      canary: {
        samples: canary.samples.length,
        errors: canaryErrors,
        status_p95_ms: percentile(canary.samples.map((s) => s.status_ms), 95),
        check_p95_ms: percentile(canary.samples.map((s) => s.check_ms).filter((v) => v !== null), 95),
      },
      clean: totals.failed === 0 && totals.duplicates === 0 && verify.not_committed === 0,
    };
    writeFileSync(opts.out, JSON.stringify(report, null, 2) + "\n");
    printSummary(report);
    if (!report.clean) process.exitCode = 1;
  } finally {
    await canary.stop().catch(() => {});
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
