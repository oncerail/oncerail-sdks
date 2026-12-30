/**
 * @oncerail/sdk — zero-dependency client for the OnceRail action ledger.
 * Field names, headers and status values follow https://oncerail.com/docs/openapi.json.
 */

export const DEFAULT_BASE_URL = "https://oncerail.com";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * Require https:// for baseUrl. Plain http:// is allowed only for local development
 * against localhost, 127.0.0.1 or [::1], so a bearer key is never sent in cleartext
 * to a remote host.
 */
export function assertSecureBaseUrl(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error(`OnceRail: baseUrl must be an absolute URL (https://...), got ${JSON.stringify(baseUrl)}.`);
  }
  if (url.protocol === "https:") return baseUrl;
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) return baseUrl;
  throw new Error(
    `OnceRail: insecure baseUrl ${JSON.stringify(baseUrl)}. Use https:// so the API key is not sent in cleartext (http:// is allowed only for localhost, 127.0.0.1 or [::1]).`,
  );
}
export const VERSION = "0.1.2";

/** Allowlisted metadata. Unknown keys are dropped by the server and listed in `dropped_metadata_keys`. */
export interface Metadata {
  amount?: number;
  recipient_count?: number;
  currency?: string;
  environment?: string;
  [key: string]: unknown;
}

export interface CheckInput {
  /** Unique per workspace. Retries must reuse the same key. */
  idempotencyKey: string;
  agentId: string;
  /** e.g. "stripe.refund", "email.send", "crm.update". */
  actionType: string;
  targetRef: string;
  summary: string;
  /** Optional SHA-256 hex digest. Computed by the server if omitted. */
  payloadHash?: string;
  /** Optional raw payload. Hashed and discarded; not stored. */
  payload?: unknown;
  metadata?: Metadata;
  /** Optional. If sent, it must match the workspace bound to the API key. */
  workspaceId?: string;
  /** Optional per-call mode. Overrides the client mode. Sent as "mode" in the JSON body when set. */
  mode?: PolicyMode;
}

export type CheckStatus = "proceed" | "duplicate" | "awaiting_approval" | "denied" | "shadow_allowed";

/** Policy evaluation mode. "shadow" records what policy would decide without blocking the side effect. */
export type PolicyMode = "enforce" | "shadow";

/** What the client does when the ledger is unreachable (network timeout, connection error, or HTTP 5xx). */
export type UnavailableBehavior = "fail_closed" | "fail_open";

/** Default per-request timeout budget in ms. */
export const DEFAULT_TIMEOUT_MS = 5000;

interface ReceiptLink {
  /** Shareable, tamper-evident receipt URL, when the API returns one. */
  receipt_url?: string;
  /** Camel-case alias of receipt_url, added by the SDK when the API returns receipt_url. */
  receiptUrl?: string;
}

interface CheckResponseBase extends ReceiptLink {
  action_id: string;
  payload_hash: string;
  policy_reason?: string;
  dropped_metadata_keys?: string[];
  /** true when the check ran in shadow mode. */
  shadow?: boolean;
  /** Mode the server evaluated, when reported. */
  mode?: PolicyMode;
  /** Policy decision recorded by the server, e.g. "shadow_allowed". */
  decision?: string;
  /** What policy would have returned in enforce mode, when the server reports it in shadow mode. */
  would_be_status?: string;
}

export interface ProceedResponse extends CheckResponseBase {
  status: "proceed";
  /** Single-use token required by commit. */
  commit_token: string;
}

export interface DuplicateResponse extends CheckResponseBase {
  status: "duplicate";
  provider_receipt_id: string | null;
  original_timestamp: string;
  /** Status of the original action, e.g. "locked", "committed", "failed", "rolled_back", "rejected". */
  action_status: string;
  message?: string;
}

export interface AwaitingApprovalResponse extends CheckResponseBase {
  status: "awaiting_approval";
  approval_id: string;
  expires_at: string;
  /** Present on the documented schema; approval_token_issued was false on live sandbox checks. */
  approval_token?: string;
  /** true when the same key was re-checked while still awaiting approval. */
  duplicate_check?: boolean;
}

export interface DeniedResponse extends CheckResponseBase {
  status: "denied";
}

/**
 * Returned when a shadow-mode check is allowed to run. Shadow mode never blocks:
 * the server records the decision it would have made and lets the side effect proceed.
 */
export interface ShadowAllowedResponse extends CheckResponseBase {
  status: "shadow_allowed";
  shadow?: boolean;
  commit_token?: string;
}

/**
 * Returned by check only when onUnavailable is "fail_open" and the ledger could not be reached:
 * network timeout, connection error, or HTTP 5xx. Auth, policy, payload-hash and duplicate
 * rejections (401, 403, 409, other 4xx) are never bypassed.
 */
export interface BypassedFailOpenResponse extends ReceiptLink {
  status: "bypassed_fail_open";
  bypassed: true;
  reason: string;
  /** HTTP status when the ledger answered with 5xx. */
  http_status?: number;
}

export type CheckResponse =
  | ProceedResponse
  | DuplicateResponse
  | AwaitingApprovalResponse
  | DeniedResponse
  | ShadowAllowedResponse;

export type CheckResult = CheckResponse | BypassedFailOpenResponse;

export function isBypassedFailOpen(value: unknown): value is BypassedFailOpenResponse {
  return !!value && typeof value === "object" && (value as { status?: unknown }).status === "bypassed_fail_open";
}

export interface CommitInput {
  commitToken: string;
  /** The canonical payload_hash returned by check (or by the approval decision). */
  payloadHash: string;
  outcome: "succeeded" | "failed";
  providerReceiptId: string;
  rollbackUrl?: string;
  rollbackPayload?: unknown;
}

export interface RollbackInput {
  /** Returned by a successful commit. */
  rollbackToken: string;
  reversalProof?: string;
  providerReceiptId?: string;
  actor?: string;
}

export interface DecisionInput {
  decision: "approved" | "rejected";
  actor: string;
  payloadHash: string;
}

export interface DecisionResponse {
  status: "approved" | "rejected";
  action_id: string;
  /**
   * Older deployments returned a single-use commit_token to the approver.
   * The live API does not give the agent a commit_token here; after approval the
   * agent claims one with POST /v1/actions/{id}/claim.
   */
  commit_token?: string;
  payload_hash: string;
}

/** POST /v1/actions/{id}/claim — single-use commit token issued to the agent after human approval. */
export interface ClaimResponse extends ReceiptLink {
  action_id: string;
  status: "proceed";
  /** Single-use token required by commit. */
  commit_token: string;
  payload_hash: string;
  expires_at?: string | null;
  /** When a claimed action that is never committed moves to needs_reconciliation. */
  claim_expires_at?: string | null;
  reason?: string;
}

export interface ClaimOptions {
  /** Canonical payload_hash returned by check. When omitted, the client loads the stored hash from GET /v1/actions/{id}. A mismatch returns 409 payload_hash_mismatch. */
  payloadHash?: string;
  /**
   * Optional claim TTL in seconds, sent as claim_ttl_seconds.
   * The live API accepts an integer from 1 to 86400. Default claim TTL is 300 seconds.
   * If the claim succeeds and commit never arrives, the action moves to needs_reconciliation after claim_expires_at.
   */
  claimTtlSeconds?: number;
}

export type ReconciliationResolution = "reconciled_succeeded" | "reconciled_failed" | "reconciled_rolled_back";

export interface ListReconciliationOptions {
  /** Workspace approver key. Required. Agent keys receive HTTP 403. */
  approverKey?: string;
}

export interface ReconciliationItem extends ReceiptLink {
  action_id: string;
  status: string;
  reason?: string;
  age_seconds?: number;
  reconciliation_owner?: string | null;
  provider_evidence?: string | null;
  payload_hash?: string;
  lookup_hint?: string;
  action_type?: string;
  summary?: string;
  idempotency_key?: string;
}

export interface ListReconciliationResponse {
  actions: ReconciliationItem[];
}

export interface ReconcileInput {
  /** Workspace approver key. Required. Agent keys receive HTTP 403. */
  approverKey?: string;
  /** Person or system resolving the interrupted action. Sent as owner. */
  owner?: string;
  /** Provider lookup evidence. Sent as provider_evidence. */
  providerEvidence?: string;
  /** reconciled_succeeded, reconciled_failed, or reconciled_rolled_back. */
  resolution: ReconciliationResolution;
  /** Provider receipt id, when known. Sent as provider_receipt_id. */
  providerReceiptId?: string;
  /** Optional note stored on the reconciliation audit event. */
  notes?: string;
}

export interface Action extends ReceiptLink {
  action_id: string;
  workspace_id?: string;
  idempotency_key?: string;
  agent_id?: string;
  action_type?: string;
  target_ref?: string;
  summary?: string;
  payload_hash?: string;
  metadata?: Metadata;
  status: string;
  outcome?: "succeeded" | "failed" | null;
  provider_receipt_id?: string | null;
  rollback_url?: string | null;
  rollback_payload_hash?: string | null;
  reversal_proof?: string | null;
  approval_id?: string | null;
  approval_expires_at?: string | null;
  policy_decision?: string | null;
  policy_reason?: string | null;
  created_at?: string;
  updated_at?: string;
  committed_at?: string | null;
  rolled_back_at?: string | null;
  /** Returned by a successful commit with outcome "succeeded". */
  rollback_token?: string | null;
  mode?: PolicyMode;
  claim_expires_at?: string | null;
  reconciliation_owner?: string | null;
  provider_evidence?: string | null;
  reconciliation_resolution?: ReconciliationResolution | string | null;
  reconciled_at?: string | null;
  reconciliation_reason?: string | null;
}

export interface AuditEvent {
  id: string;
  action_id?: string;
  seq: number;
  event_type: string;
  actor: string | null;
  payload: Record<string, unknown>;
  prev_hash: string;
  event_hash: string;
  created_at: string;
}

export interface ActionWithAudit extends Action {
  audit_events: AuditEvent[];
  hash_chain_valid: boolean;
}

export interface ListActionsResponse {
  workspace_id: string;
  actions: ActionWithAudit[];
}

export interface StatusResponse {
  ok: boolean;
  service: string;
  uptime_seconds: number;
  database: Record<string, unknown>;
  verified_actions: number;
  api_latency_ms: number;
  timestamp: string;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface OnceRailOptions {
  /** Workspace agent key. Falls back to process.env.ONCERAIL_API_KEY. */
  apiKey?: string;
  /** Defaults to https://oncerail.com. */
  baseUrl?: string;
  /** Sent as X-OnceRail-Workspace on every call. Must match the key's workspace. */
  workspaceId?: string;
  /** Custom fetch (defaults to globalThis.fetch). */
  fetch?: FetchLike;
  /** Per-request timeout budget in ms. Default 5000. */
  timeoutMs?: number;
  /**
   * "fail_closed" (default): throw on network timeout, connection error, or HTTP 5xx. Safe for Stripe refunds and payments.
   * "fail_open": on network timeout, connection error, or HTTP 5xx from check only, log a warning and return
   * { status: "bypassed_fail_open", bypassed: true, reason }. 401, 403, 409 and other 4xx always throw.
   */
  onUnavailable?: UnavailableBehavior;
  /** Default policy mode for check and runOnce. Per-call mode overrides it. Not sent unless set. */
  mode?: PolicyMode;
  /** Called with the warning message when a check is bypassed in fail_open mode. Defaults to console.warn. */
  onWarning?: (message: string) => void;
  /** Extra headers. */
  headers?: Record<string, string>;
}

export class OnceRailError extends Error {
  readonly status: number;
  /** Server error code, e.g. "payload_hash_mismatch", "already_committed", "forbidden". */
  readonly code: string | undefined;
  readonly body: unknown;
  readonly requestId: string | undefined;

  constructor(message: string, status: number, body: unknown, requestId?: string) {
    super(message);
    this.name = "OnceRailError";
    this.status = status;
    this.body = body;
    this.requestId = requestId;
    const code = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
    this.code = typeof code === "string" ? code : undefined;
  }
}

/** What the side-effect callback returns so the SDK can commit the provider receipt. */
export interface RunOnceReceipt {
  providerReceiptId: string;
  rollbackUrl?: string;
  rollbackPayload?: unknown;
}

export interface RunOnceContext {
  /** null when the side effect runs without a ledger lock (fail_open bypass). */
  actionId: string | null;
  /** null when the side effect runs without a ledger lock (shadow without commit token, or fail_open bypass). */
  commitToken: string | null;
  payloadHash: string | null;
  /** The check, claim, or approval result that unlocked execution. */
  check: CheckResult | ClaimResponse | DecisionResponse | ActionWithAudit;
}

export type RunOnceFn<T> = (
  ctx: RunOnceContext,
) => Promise<T | RunOnceReceipt | (T & Partial<RunOnceReceipt>)> | T | RunOnceReceipt | (T & Partial<RunOnceReceipt>);

export interface RunOnceOptions {
  /**
   * When check returns awaiting_approval, poll GET /v1/actions/{id} for up to this many ms.
   * Default 0: return immediately with status "awaiting_approval".
   */
  waitForApprovalMs?: number;
  /** Poll interval while waiting. Default 2000. */
  pollIntervalMs?: number;
  /**
   * Optional commit_token to use for an approved action instead of claiming one.
   * When omitted, runOnce claims the single-use token with POST /v1/actions/{id}/claim
   * after the action is approved.
   */
  commitToken?: string;
  /**
   * If the side effect throws, record outcome "failed" with this receipt id before rethrowing.
   * Default false: leave the action locked so a retry is reported as a duplicate, never re-executed.
   */
  commitFailureOnError?: boolean | ((error: unknown) => string);
  /** Extract the provider receipt id from the callback result. Defaults to providerReceiptId, then id. */
  receiptId?: (result: unknown) => string | undefined;
  /** Optional per-call mode for the check. Overrides the client mode. */
  mode?: PolicyMode;
}

export interface RunOnceExecuted<T> extends ReceiptLink {
  status: "executed";
  executed: true;
  /** null when the side effect ran without a ledger lock (shadow mode without a commit token, or fail_open bypass). */
  actionId: string | null;
  payloadHash: string | null;
  /** true when the check ran in shadow mode. */
  shadow?: boolean;
  /** true when the ledger was unreachable and onUnavailable "fail_open" let the side effect run unrecorded. */
  bypassed?: boolean;
  reason?: string;
  /** The check result, present for shadow and bypassed executions. */
  check?: CheckResult;
  result: T;
  providerReceiptId: string | null;
  /** null when nothing was committed (shadow mode without a commit token, or fail_open bypass). */
  commit: Action | null;
  /** Present when the commit outcome was "succeeded". */
  rollbackToken: string | null;
}

export interface RunOnceSkipped extends ReceiptLink {
  status: "duplicate" | "awaiting_approval" | "denied" | "rejected" | "approval_timeout" | "approved_commit_token_required";
  executed: false;
  actionId: string;
  payloadHash?: string;
  check: CheckResponse;
  /** Latest action record, when the SDK polled it. */
  action?: ActionWithAudit;
  approvalId?: string;
  approvalUrl?: string;
  expiresAt?: string;
  providerReceiptId?: string | null;
  reason?: string;
}

export type RunOnceResult<T> = RunOnceExecuted<T> | RunOnceSkipped;

type Json = Record<string, unknown>;

function envApiKey(): string | undefined {
  const p = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return p?.env?.ONCERAIL_API_KEY;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stripUndefined(obj: Json): Json {
  const out: Json = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out;
}

export class OnceRail {
  readonly baseUrl: string;
  readonly workspaceId: string | undefined;
  private readonly apiKey: string;
  private readonly fetchImpl: FetchLike;
  private readonly extraHeaders: Record<string, string>;
  readonly onUnavailable: UnavailableBehavior;
  readonly mode: PolicyMode | undefined;
  readonly timeoutMs: number;
  private readonly onWarning: (message: string) => void;

  constructor(options: OnceRailOptions | string = {}) {
    const opts: OnceRailOptions = typeof options === "string" ? { apiKey: options } : options;
    const apiKey = opts.apiKey ?? envApiKey();
    if (!apiKey) {
      throw new Error("OnceRail: apiKey is required (pass { apiKey } or set ONCERAIL_API_KEY).");
    }
    const f = opts.fetch ?? (globalThis.fetch as FetchLike | undefined);
    if (!f) throw new Error("OnceRail: global fetch is not available. Use Node 18+ or pass { fetch }.");
    this.apiKey = apiKey;
    this.baseUrl = assertSecureBaseUrl(opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.workspaceId = opts.workspaceId;
    this.fetchImpl = f;
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error(`OnceRail: timeoutMs must be a positive number of milliseconds, got ${JSON.stringify(opts.timeoutMs)}.`);
    }
    this.timeoutMs = timeoutMs;
    const onUnavailable = opts.onUnavailable ?? "fail_closed";
    if (onUnavailable !== "fail_closed" && onUnavailable !== "fail_open") {
      throw new Error(`OnceRail: onUnavailable must be "fail_closed" or "fail_open", got ${JSON.stringify(opts.onUnavailable)}.`);
    }
    this.onUnavailable = onUnavailable;
    this.mode = assertMode(opts.mode, "mode");
    this.onWarning = opts.onWarning ?? ((message) => console.warn(message));
    this.extraHeaders = opts.headers ?? {};
  }

  private async request<T>(method: "GET" | "POST", path: string, body?: unknown, key?: string): Promise<T> {
    // Caller headers go first and are lower-cased, so no casing of "Authorization"
    // (or of the workspace header) can replace the credentials the client sets below.
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(this.extraHeaders)) {
      const lower = name.toLowerCase();
      if (lower === "authorization" || lower === "x-oncerail-key" || lower === "x-oncerail-workspace") continue;
      headers[lower] = value;
    }
    headers["accept"] = "application/json";
    headers["user-agent"] = `oncerail-sdk-js/${VERSION}`;
    if (this.workspaceId) headers["x-oncerail-workspace"] = this.workspaceId;
    if (body !== undefined) headers["content-type"] = "application/json";
    headers["authorization"] = `Bearer ${key ?? this.apiKey}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let res: Response;
    let text: string;
    try {
      try {
        res = await this.fetchImpl(this.baseUrl + path, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (error) {
        if (controller.signal.aborted) {
          throw new OnceRailUnavailableError(`OnceRail request timed out after ${this.timeoutMs} ms`, "timeout", undefined, error);
        }
        const detail = error instanceof Error ? error.message : String(error);
        throw new OnceRailUnavailableError(`OnceRail connection error: ${detail}`, "connection_error", undefined, error);
      }
      try {
        text = await res.text();
      } catch (error) {
        if (controller.signal.aborted) {
          throw new OnceRailUnavailableError(`OnceRail request timed out after ${this.timeoutMs} ms`, "timeout", undefined, error);
        }
        throw new OnceRailUnavailableError("OnceRail connection error while reading the response", "connection_error", undefined, error);
      }
    } finally {
      clearTimeout(timer);
    }
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    if (!res.ok) {
      const msg =
        data && typeof data === "object" && typeof (data as { message?: unknown }).message === "string"
          ? (data as { message: string }).message
          : `OnceRail request failed with HTTP ${res.status}`;
      const requestId = res.headers.get("x-request-id") ?? undefined;
      if (res.status >= 500) {
        throw new OnceRailUnavailableError(msg, "http_5xx", res.status, data, requestId);
      }
      throw new OnceRailError(msg, res.status, data, requestId);
    }
    return withReceiptAlias(data) as T;
  }

  /** POST /v1/actions/check — lock an idempotency key and evaluate policy. */
  async check(input: CheckInput): Promise<CheckResult> {
    const body = stripUndefined({
      idempotency_key: input.idempotencyKey,
      agent_id: input.agentId,
      action_type: input.actionType,
      target_ref: input.targetRef,
      summary: input.summary,
      payload_hash: input.payloadHash,
      payload: input.payload,
      metadata: input.metadata,
      workspace_id: input.workspaceId,
      mode: assertMode(input.mode, "mode") ?? this.mode,
    });
    try {
      return await this.request<CheckResponse>("POST", "/v1/actions/check", body);
    } catch (error) {
      if (this.onUnavailable === "fail_open" && error instanceof OnceRailUnavailableError) {
        const bypass: BypassedFailOpenResponse = {
          status: "bypassed_fail_open",
          bypassed: true,
          reason: error.reason === "http_5xx" ? `http_${error.status}: ${error.message}` : `${error.reason}: ${error.message}`,
        };
        if (error.reason === "http_5xx") bypass.http_status = error.status;
        this.onWarning(`OnceRail: ledger unavailable (${bypass.reason}); onUnavailable is "fail_open", so the check was bypassed and the action is not recorded.`);
        return bypass;
      }
      throw error;
    }
  }

  /** POST /v1/actions/{id}/commit — store the provider receipt and burn the single-use commit token. */
  commit(actionId: string, input: CommitInput): Promise<Action> {
    const body = stripUndefined({
      commit_token: input.commitToken,
      payload_hash: input.payloadHash,
      outcome: input.outcome,
      provider_receipt_id: input.providerReceiptId,
      rollback_url: input.rollbackUrl,
      rollback_payload: input.rollbackPayload,
    });
    return this.request<Action>("POST", `/v1/actions/${encodeURIComponent(actionId)}/commit`, body);
  }

  /** POST /v1/actions/{id}/rollback — record reversal proof. Requires the rollback_token from commit. */
  rollback(actionId: string, input: RollbackInput): Promise<Action> {
    const body = stripUndefined({
      rollback_token: input.rollbackToken,
      reversal_proof: input.reversalProof,
      provider_receipt_id: input.providerReceiptId,
      actor: input.actor,
    });
    return this.request<Action>("POST", `/v1/actions/${encodeURIComponent(actionId)}/rollback`, body);
  }

  /** GET /v1/actions/{id} — one action plus its tamper-evident audit chain. */
  getAction(actionId: string): Promise<ActionWithAudit> {
    return this.request<ActionWithAudit>("GET", `/v1/actions/${encodeURIComponent(actionId)}`);
  }

  /** GET /v1/actions — recent actions for the workspace (limit default 50, max 100). */
  listActions(options: { limit?: number; workspaceId?: string } = {}): Promise<ListActionsResponse> {
    const q = new URLSearchParams();
    if (options.limit !== undefined) q.set("limit", String(options.limit));
    if (options.workspaceId !== undefined) q.set("workspace_id", options.workspaceId);
    const qs = q.toString();
    return this.request<ListActionsResponse>("GET", `/v1/actions${qs ? "?" + qs : ""}`);
  }

  /**
   * POST /v1/actions/{id}/claim — claim the single-use commit_token after a human approves.
   * Call with the agent key once GET /v1/actions/{id} reports status "approved".
   * Returns { action_id, status: "proceed", commit_token, payload_hash, expires_at }.
   * HTTP 409 if the action is not approved, or if the token was already claimed.
   */
  async claim(actionId: string, options: ClaimOptions = {}): Promise<ClaimResponse> {
    let payloadHash = options.payloadHash;
    if (!payloadHash) {
      const action = await this.getAction(actionId);
      payloadHash = typeof action.payload_hash === "string" ? action.payload_hash : undefined;
    }
    if (!payloadHash) throw new Error("OnceRail.claim: the stored action did not include a payload_hash.");
    const body = stripUndefined({
      payload_hash: payloadHash,
      claim_ttl_seconds: options.claimTtlSeconds,
    });
    return this.request<ClaimResponse>("POST", `/v1/actions/${encodeURIComponent(actionId)}/claim`, body);
  }

  /**
   * GET /v1/reconciliation — list actions in needs_reconciliation for the workspace.
   * Requires the workspace APPROVER key; agent keys get 403.
   */
  listReconciliation(options: ListReconciliationOptions = {}): Promise<ListReconciliationResponse> {
    if (!options.approverKey) throw new Error("OnceRail.listReconciliation: approverKey is required.");
    return this.request<ListReconciliationResponse>("GET", "/v1/reconciliation", undefined, options.approverKey);
  }

  /**
   * POST /v1/actions/{id}/reconcile — resolve a needs_reconciliation action.
   * Requires the workspace APPROVER key; agent keys get 403.
   * Body fields: owner, provider_evidence, resolution, provider_receipt_id, notes.
   */
  reconcile(actionId: string, input: ReconcileInput): Promise<Action> {
    if (!input?.approverKey) throw new Error("OnceRail.reconcile: approverKey is required.");
    const body = stripUndefined({
      owner: input.owner,
      provider_evidence: input.providerEvidence,
      resolution: input.resolution,
      provider_receipt_id: input.providerReceiptId,
      notes: input.notes,
    });
    return this.request<Action>(
      "POST",
      `/v1/actions/${encodeURIComponent(actionId)}/reconcile`,
      body,
      input.approverKey,
    );
  }

  /**
   * POST /v1/actions/{id}/decision — approve or reject a gated action.
   * Requires the workspace APPROVER key; agent keys get 403. Pass it explicitly so the
   * approver key never has to live inside the agent process.
   */
  decide(actionId: string, input: DecisionInput, approverKey: string): Promise<DecisionResponse> {
    if (!approverKey) throw new Error("OnceRail.decide: approverKey is required.");
    return this.request<DecisionResponse>(
      "POST",
      `/v1/actions/${encodeURIComponent(actionId)}/decision`,
      { decision: input.decision, actor: input.actor, payload_hash: input.payloadHash },
      approverKey,
    );
  }

  /** GET /v1/status — public health endpoint. */
  status(): Promise<StatusResponse> {
    return this.request<StatusResponse>("GET", "/v1/status");
  }

  /** Human approval page for an action: https://oncerail.com/approvals/{action_id}. */
  approvalUrl(actionId: string): string {
    return `${this.baseUrl}/approvals/${encodeURIComponent(actionId)}`;
  }

  /**
   * Poll GET /v1/actions/{id} until the action leaves awaiting_approval or the timeout passes.
   * After approval the live API reports status "approved"; after rejection, "rejected".
   * GET never returns commit_token. Claim it afterwards with claim().
   */
  async waitForApproval(
    actionId: string,
    options: { timeoutMs?: number; pollIntervalMs?: number } = {},
  ): Promise<ActionWithAudit> {
    const timeoutMs = options.timeoutMs ?? 30000;
    const interval = options.pollIntervalMs ?? 2000;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const action = await this.getAction(actionId);
      if (action.status !== "awaiting_approval") return action;
      if (Date.now() + interval > deadline) return action;
      await sleep(interval);
    }
  }

  /**
   * Run a side effect at most once.
   *
   * - proceed: runs fn, then commits the provider receipt (outcome "succeeded").
   * - duplicate: fn is NOT run; returns the original action's receipt.
   * - awaiting_approval: fn is NOT run. Optionally waits (waitForApprovalMs). If the action
   *   is approved, the SDK claims a single-use commit_token (unless options.commitToken is
   *   supplied) and then runs fn and commits.
   * - duplicate: if the existing action was approved and not yet claimed, the SDK claims
   *   the commit_token and runs fn. Otherwise fn is NOT run.
   * - denied: fn is NOT run.
   *
   * If fn throws, the error is rethrown. By default nothing is committed, so the lock stays
   * held and a retry comes back as a duplicate instead of executing the side effect again.
   */
  async runOnce<T = unknown>(input: CheckInput, fn: RunOnceFn<T>, options: RunOnceOptions = {}): Promise<RunOnceResult<T>> {
    const mode = assertMode(options.mode, "mode") ?? input.mode;
    const check = await this.check(mode !== undefined ? { ...input, mode } : input);

    if (isBypassedFailOpen(check)) {
      // fail_open: the ledger is unreachable, so run the side effect without a lock or commit.
      const result = await fn({ actionId: null, commitToken: null, payloadHash: null, check });
      return {
        status: "executed",
        executed: true,
        bypassed: true,
        actionId: null,
        payloadHash: null,
        result: result as T,
        providerReceiptId: extractReceipt(result, options.receiptId)?.providerReceiptId ?? null,
        commit: null,
        rollbackToken: null,
        check,
        reason: check.reason,
      };
    }

    if (isShadowResult(check, mode ?? this.mode)) {
      return this.executeShadow(check, fn, options);
    }

    if (check.status === "proceed") {
      return this.claimAndExecute(
        check.action_id,
        check.payload_hash,
        check,
        fn,
        options,
        {
          executed: false,
          actionId: check.action_id,
          payloadHash: check.payload_hash,
          check,
        },
      );
    }

    if (check.status === "shadow_allowed") {
      return this.executeShadow(check, fn, options);
    }

    if (check.status === "denied") {
      return {
        status: "denied",
        executed: false,
        actionId: check.action_id,
        payloadHash: check.payload_hash,
        check,
        reason: check.policy_reason,
      };
    }

    if (check.status === "duplicate") {
      const resumed = await this.tryResumeApproved(check, fn, options);
      if (resumed) return resumed;
      return {
        status: check.action_status === "rejected" ? "rejected" : "duplicate",
        executed: false,
        actionId: check.action_id,
        payloadHash: check.payload_hash,
        check,
        providerReceiptId: check.provider_receipt_id,
        reason: check.message,
      };
    }

    // awaiting_approval
    const base = {
      executed: false as const,
      actionId: check.action_id,
      payloadHash: check.payload_hash,
      check,
      approvalId: check.approval_id,
      approvalUrl: this.approvalUrl(check.action_id),
      expiresAt: check.expires_at,
      reason: check.policy_reason,
    };
    if (!options.waitForApprovalMs || options.waitForApprovalMs <= 0) {
      return { status: "awaiting_approval", ...base };
    }
    const action = await this.waitForApproval(check.action_id, {
      timeoutMs: options.waitForApprovalMs,
      pollIntervalMs: options.pollIntervalMs,
    });
    if (action.status === "awaiting_approval") return { status: "approval_timeout", ...base, action };
    if (action.status === "rejected") return { status: "rejected", ...base, action };
    if (isApprovedForClaim(action)) {
      return this.claimAndExecute(check.action_id, action.payload_hash ?? check.payload_hash, check, fn, options, { ...base, action });
    }
    // committed, failed, rolled_back, expired, or anything else: never execute again.
    return {
      status: "duplicate",
      ...base,
      action,
      providerReceiptId: action.provider_receipt_id ?? null,
    };
  }

  private async tryResumeApproved<T>(
    check: DuplicateResponse,
    fn: RunOnceFn<T>,
    options: RunOnceOptions,
  ): Promise<RunOnceResult<T> | null> {
    const dupStatus = check.action_status;
    if (dupStatus !== "locked" && dupStatus !== "approved") return null;
    const action = await this.getAction(check.action_id);
    // Only resume actions that went through the approval gate and are approved.
    // Live status after approval is "approved". Older responses used "locked"
    // with policy_decision "awaiting_approval". A plain in-flight lock is not claimed.
    if (!isApprovedForClaim(action)) return null;
    const skipped: Omit<RunOnceSkipped, "status"> = {
      executed: false,
      actionId: check.action_id,
      payloadHash: check.payload_hash,
      check,
      action,
      providerReceiptId: check.provider_receipt_id,
      reason: check.message,
    };
    return this.claimAndExecute(
      check.action_id,
      action.payload_hash ?? check.payload_hash,
      check,
      fn,
      options,
      skipped,
    );
  }

  /**
   * Obtain a commit token for an approved action and execute.
   * Uses options.commitToken when the caller already has one; otherwise claims once.
   * A 409 from claim means the action is not claimable or was already claimed: fn is not run.
   */
  private async claimAndExecute<T>(
    actionId: string,
    payloadHash: string,
    check: CheckResponse,
    fn: RunOnceFn<T>,
    options: RunOnceOptions,
    skipped: Omit<RunOnceSkipped, "status">,
  ): Promise<RunOnceResult<T>> {
    if (options.commitToken) {
      return this.execute(actionId, options.commitToken, payloadHash, check, fn, options);
    }
    let claimed: ClaimResponse;
    try {
      claimed = await this.claim(actionId, { payloadHash });
    } catch (error) {
      if (error instanceof OnceRailError && error.status === 409) {
        return {
          ...skipped,
          status: "duplicate",
          reason: error.message,
        };
      }
      throw error;
    }
    if (!claimed?.commit_token) {
      return { ...skipped, status: "approved_commit_token_required", reason: "claim did not return a commit_token" };
    }
    return this.execute(
      actionId,
      claimed.commit_token,
      claimed.payload_hash ?? payloadHash,
      claimed,
      fn,
      options,
    );
  }

  /**
   * Shadow mode never blocks the side effect. With a commit_token the action is committed as usual;
   * without one the callback runs and nothing is committed.
   */
  private async executeShadow<T>(
    check: CheckResponse,
    fn: RunOnceFn<T>,
    options: RunOnceOptions,
  ): Promise<RunOnceExecuted<T>> {
    const c = check as CheckResponse & { commit_token?: string };
    if (!(typeof c.commit_token === "string" && c.commit_token) && c.action_id && c.payload_hash) {
      try {
        const claimed = await this.claim(c.action_id, { payloadHash: c.payload_hash });
        if (claimed?.commit_token) {
          c.commit_token = claimed.commit_token;
          c.payload_hash = claimed.payload_hash ?? c.payload_hash;
        }
      } catch {
        // Shadow mode still runs the callback if the claim is not granted.
      }
    }
    if (typeof c.commit_token === "string" && c.commit_token) {
      const executed = await this.execute(c.action_id, c.commit_token, c.payload_hash, check, fn, options);
      return { ...executed, shadow: true, check };
    }
    const result = await fn({ actionId: c.action_id ?? null, commitToken: null, payloadHash: c.payload_hash ?? null, check });
    const out: RunOnceExecuted<T> = {
      status: "executed",
      executed: true,
      shadow: true,
      actionId: c.action_id ?? null,
      payloadHash: c.payload_hash ?? null,
      result: result as T,
      providerReceiptId: extractReceipt(result, options.receiptId)?.providerReceiptId ?? null,
      commit: null,
      rollbackToken: null,
      check,
    };
    if (c.receipt_url) {
      out.receipt_url = c.receipt_url;
      out.receiptUrl = c.receipt_url;
    }
    return out;
  }

  private async execute<T>(
    actionId: string,
    commitToken: string,
    payloadHash: string,
    check: CheckResponse,
    fn: RunOnceFn<T>,
    options: RunOnceOptions,
  ): Promise<RunOnceExecuted<T>> {
    let result: unknown;
    try {
      result = await fn({ actionId, commitToken, payloadHash, check });
    } catch (error) {
      if (options.commitFailureOnError) {
        const receiptId =
          typeof options.commitFailureOnError === "function"
            ? options.commitFailureOnError(error)
            : `error:${error instanceof Error ? error.name : "unknown"}`;
        try {
          await this.commit(actionId, {
            commitToken,
            payloadHash,
            outcome: "failed",
            providerReceiptId: receiptId,
          });
        } catch {
          // Keep the original side-effect error.
        }
      }
      throw error;
    }
    const receipt = extractReceipt(result, options.receiptId);
    if (!receipt) {
      throw new Error(
        `OnceRail.runOnce: the callback must return a provider receipt id (a string, { providerReceiptId }, or an object with an "id"), or pass options.receiptId. Action ${actionId} stays locked and was not committed.`,
      );
    }
    const commit = await this.commit(actionId, {
      commitToken,
      payloadHash,
      outcome: "succeeded",
      providerReceiptId: receipt.providerReceiptId,
      rollbackUrl: receipt.rollbackUrl,
      rollbackPayload: receipt.rollbackPayload,
    });
    const executed: RunOnceExecuted<T> = {
      status: "executed",
      executed: true,
      actionId,
      payloadHash,
      result: result as T,
      providerReceiptId: receipt.providerReceiptId,
      commit,
      rollbackToken: commit?.rollback_token ?? null,
    };
    const link = commit?.receipt_url ?? (check as ReceiptLink | undefined)?.receipt_url;
    if (link) {
      executed.receipt_url = link;
      executed.receiptUrl = link;
    }
    return executed;
  }
}

/** Approved gated actions are claimable. Live status is "approved"; older approvals reported "locked". */
function isApprovedForClaim(action: { status?: string; policy_decision?: string | null }): boolean {
  if (action.status === "approved") return true;
  return action.status === "locked" && action.policy_decision === "awaiting_approval";
}

function extractReceipt(result: unknown, custom?: (r: unknown) => string | undefined): RunOnceReceipt | null {
  if (custom) {
    const id = custom(result);
    return id ? { providerReceiptId: id } : null;
  }
  if (typeof result === "string" && result) return { providerReceiptId: result };
  if (result && typeof result === "object") {
    const r = result as Record<string, unknown>;
    const id = typeof r.providerReceiptId === "string" ? r.providerReceiptId : typeof r.id === "string" ? r.id : undefined;
    if (!id) return null;
    return {
      providerReceiptId: id,
      rollbackUrl: typeof r.rollbackUrl === "string" ? r.rollbackUrl : undefined,
      rollbackPayload: r.rollbackPayload,
    };
  }
  return null;
}

export default OnceRail;

function assertMode(mode: unknown, label: string): PolicyMode | undefined {
  if (mode === undefined || mode === null) return undefined;
  if (mode === "enforce" || mode === "shadow") return mode;
  throw new Error(`OnceRail: ${label} must be "enforce" or "shadow", got ${JSON.stringify(mode)}.`);
}

/** Shadow result: explicit shadow_allowed, or shadow: true on a response that is not a duplicate. */
function isShadowResult(check: CheckResponse, mode: PolicyMode | undefined): boolean {
  if (check.status === "shadow_allowed" || check.decision === "shadow_allowed") return true;
  if (check.status === "duplicate") return false;
  return check.shadow === true && mode === "shadow";
}

function withReceiptAlias<T>(data: T): T {
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const d = data as Record<string, unknown>;
    if (typeof d.receipt_url === "string" && d.receiptUrl === undefined) d.receiptUrl = d.receipt_url;
    if (Array.isArray(d.actions)) for (const a of d.actions) withReceiptAlias(a);
  }
  return data;
}

/**
 * The ledger could not be reached or answered with HTTP 5xx: network timeout, connection error, or 5xx.
 * Subclass of OnceRailError, so existing instanceof OnceRailError handling still works.
 * status is the HTTP status for 5xx, or 0 for timeout and connection errors.
 */
export class OnceRailUnavailableError extends OnceRailError {
  readonly reason: "timeout" | "connection_error" | "http_5xx";
  override readonly cause: unknown;
  constructor(message: string, reason: "timeout" | "connection_error" | "http_5xx", status?: number, cause?: unknown, requestId?: string) {
    super(message, status ?? 0, cause, requestId);
    this.name = "OnceRailUnavailableError";
    this.reason = reason;
    this.cause = cause;
  }
}
