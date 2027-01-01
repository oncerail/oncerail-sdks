import { parentPort, workerData } from "node:worker_threads";

// Runs on its own thread so a busy main thread is never counted as server latency.
const origin = workerData.origin;
const key = workerData.key;
const intervalMs = workerData.intervalMs || 5000;
const timeoutMs = workerData.timeoutMs || 30000;
const userAgent = "oncerail-loadtest";

async function timed(method, path, body, auth) {
  const started = Date.now();
  try {
    const response = await fetch(origin + path, {
      method,
      headers: {
        authorization: auth ? `Bearer ${auth}` : undefined,
        "content-type": "application/json",
        "user-agent": userAgent,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, body: json, ms: Date.now() - started };
  } catch {
    return { status: 0, body: null, ms: Date.now() - started };
  }
}

async function sample() {
  const status = await timed("GET", "/v1/status");
  const k = `canary_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const check = key
    ? await timed(
        "POST",
        "/v1/actions/check",
        {
          idempotency_key: k,
          agent_id: "oncerail-loadtest-canary",
          action_type: "email.send",
          target_ref: k,
          summary: "Load test canary",
          metadata: { amount: 0, recipient_count: 1, currency: "USD" },
        },
        key,
      )
    : null;
  parentPort.postMessage({
    at: new Date().toISOString(),
    status_code: status.status,
    status_ok: status.status === 200 && status.body?.ok === true,
    status_ms: status.ms,
    check_code: check ? check.status : null,
    check_ok: check ? check.status === 200 : null,
    check_ms: check ? check.ms : null,
  });
}

let running = false;
const timer = setInterval(async () => {
  if (running) return;
  running = true;
  try {
    await sample();
  } finally {
    running = false;
  }
}, intervalMs);

parentPort.on("message", (msg) => {
  if (msg === "stop") {
    clearInterval(timer);
    parentPort.close();
  }
});
