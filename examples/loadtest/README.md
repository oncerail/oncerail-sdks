# OnceRail load test

This script runs the public OnceRail load test. It checks, claims, and commits independent actions, runs a retry storm on the same idempotency key, and replays commits. It writes measured results to `results.json` next to the script.

```bash
git clone https://github.com/oncerail/oncerail-sdks
cd oncerail-sdks
node examples/loadtest/run.mjs
```

The script needs Node 18 or newer and uses `fetch` only. It sends `User-Agent: oncerail-loadtest`. If no keys are set, it creates a sandbox workspace and names it `oncerail-loadtest`.

Environment variables:

- `ONCERAIL_ORIGIN` defaults to `https://oncerail.com`
- `ONCERAIL_AGENT_KEY` reuses an existing agent key
- `ONCERAIL_APPROVER_KEY` reuses an existing approver key

The API write limit is 60 requests per minute per IP. The script waits when that window is nearly used and stops a concurrency step if the limit is reached.
