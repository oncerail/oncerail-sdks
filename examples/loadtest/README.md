# OnceRail load and contention test

This script runs the load and contention tests behind the numbers on [oncerail.com/benchmarks](https://oncerail.com/benchmarks). It sends agent actions through OnceRail, has many agents race for the same action, and retries committed actions, then reports what happened.

It checks three things:

- Under load, every action that goes through check, claim and commit ends up committed once, with its receipt.
- When many agents race for the same action, exactly one of them gets to execute it.
- When a client retries a commit, it gets the original receipt back and nothing runs again.

## Run it

You need Node 18 or newer. The script has no dependencies.

```bash
git clone https://github.com/oncerail/oncerail-sdks
cd oncerail-sdks
node examples/loadtest/run.mjs
```

With no options, it runs 50 actions at concurrency 8, a storm of 2 actions with 20 agents each, and 20 replays. It prints a summary and writes the full results to `examples/loadtest/results.json`.

```bash
node examples/loadtest/run.mjs --actions 200 --concurrency 8 --storm-actions 2 --storm-agents 20
```

Options:

| Option | Default | What it does |
| --- | --- | --- |
| `--actions N` | 50 | Independent actions in the load stage |
| `--concurrency N` | 8 | Actions in flight at once |
| `--storm-actions N` | 2 | Actions in the contention storm |
| `--storm-agents N` | 20 | Agents racing for each storm action |
| `--replays N` | 20 | Committed actions to retry |
| `--skip-load` | | Run only the storm and replays |
| `--skip-storm` | | Run only the load stage and replays |
| `--large` | | Allow runs above 1,000 actions or 5,000 storm requests |
| `--out FILE` | `results.json` | Where to write the JSON results |

Environment variables:

- `ONCERAIL_ORIGIN` defaults to `https://oncerail.com`.
- `ONCERAIL_AGENT_KEY` uses an existing workspace. When it is not set, the script creates a sandbox workspace with `POST /v1/sandbox/session`, which needs no signup.
- `ONCERAIL_APPROVER_KEY` lets the script name a workspace it created `oncerail-loadtest`.
- `ONCERAIL_LOADTEST_OUT` sets the results file, the same as `--out`.

## Keys and limits

The public sandbox at https://oncerail.com is free and needs no signup. Open the site and copy the sandbox keys, or let the script create a workspace for you. The sandbox is rate limited, and sandbox workspaces have a monthly action allowance, so keep runs there small.

Runs above 1,000 actions or 5,000 storm requests stop unless you pass `--large`. Big runs belong on your own workspace or plan. When the API answers 429 or a retryable 503, the script waits and retries with backoff, and the summary counts those retries.

## What each part does

The load stage runs independent actions. Each action is `POST /v1/actions/check`, then `POST /v1/actions/{id}/claim`, then `POST /v1/actions/{id}/commit` with a provider receipt. The script records the latency of each step.

The contention storm picks one idempotency key and has every agent call check with it at the same moment. Then every agent tries to claim the action, and the winner commits it. The script reads the action back and confirms that the checks produced one action, one claim succeeded, and the ledger holds one commit and one receipt.

The replay step sends the same commit again for actions that already committed. A retry passes when the response carries the original receipt and the ledger still shows one commit.

At the end, the script reads back every action it created and looks for commits without a receipt, receipts that do not match, receipts shared by two actions, and actions with more than one commit event.

While the test runs, a canary on a separate worker thread calls `GET /v1/status` and one check every 5 seconds, so a busy test process is never counted as server latency.

Every request has a 30 second timeout.

## Reading the results

The summary shows committed, failed and duplicate counts, actions per second, and p50, p95 and p99 latency for check, claim and commit. It also shows how many requests were retried after a 429 or a retryable 503. The run is clean when every action committed, every storm action had exactly one winner, every replay returned the original receipt, and the read-back found no duplicates. The script exits with 0 when the run is clean and 1 when it is not.

## Our published run

On 1 January 2027 we ran this test against a dedicated copy of the OnceRail API on Cloudflare Workers and Postgres:

- 1,000,000 of 1,000,000 actions committed, 0 failed, 0 duplicates.
- About 150 actions per second at concurrency 128, over 1 hour 50 minutes.
- A contention storm of 100 actions with 500 agents each. Every action had exactly 1 winner, and 100 of 100 replays returned the original receipt.
- A separate 100,000-action run, measured from a client in Europe, recorded these latencies:

| Step | p50 | p95 | p99 |
| --- | --- | --- | --- |
| check | 285 ms | 332 ms | 382 ms |
| claim | 260 ms | 297 ms | 341 ms |
| commit | 277 ms | 320 ms | 369 ms |

The full results and method are on [oncerail.com/benchmarks](https://oncerail.com/benchmarks).

## Your own stack

Point `ONCERAIL_ORIGIN` at any deployment that serves the OnceRail API, and set `ONCERAIL_AGENT_KEY` to a key from that deployment:

```bash
ONCERAIL_ORIGIN=https://oncerail.example.com ONCERAIL_AGENT_KEY=... node examples/loadtest/run.mjs --actions 200
```

The same checks apply to a homegrown idempotency layer if you put a small adapter in front of it that speaks the check, claim and commit endpoints.
