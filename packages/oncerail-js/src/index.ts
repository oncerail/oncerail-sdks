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
export const VERSION = "0.1.0";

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
}

export type CheckStatus = "proceed" | "duplicate" | "awaiting_approval" | "denied";

interface CheckResponseBase {
  action_id: string;
  payload_hash: string;
  policy_reason?: string;
  dropped_metadata_keys?: string[];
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

export type CheckResponse =
  | ProceedResponse
  | DuplicateResponse
  | AwaitingApprovalResponse
  | DeniedResponse;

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
export interface ClaimResponse {
  action_id: string;
  status: "proceed";
  /** Single-use token required by commit. */
  commit_token: string;
  payload_hash: string;
  expires_at?: string | null;
}

export interface Action {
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
  /** Per-request timeout in ms. Default 30000. */
  timeoutMs?: number;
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
  actionId: string;
  commitToken: string;
  payloadHash: string;
  /** The check, claim, or approval result that unlocked execution. */
  check: CheckResponse | ClaimResponse | DecisionResponse | ActionWithAudit;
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
}

export interface RunOnceExecuted<T> {
  status: "executed";
  executed: true;
  actionId: string;
  payloadHash: string;
  result: T;
  providerReceiptId: string;
  commit: Action;
  /** Present when the commit outcome was "succeeded". */
  rollbackToken: string | null;
}

export interface RunOnceSkipped {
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
  private readonly timeoutMs: number;
  private readonly extraHeaders: Record<string, string>;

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
    this.timeoutMs = opts.timeoutMs ?? 30000;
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
    try {
      res = await this.fetchImpl(this.baseUrl + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    const text = await res.text();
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
      throw new OnceRailError(msg, res.status, data, res.headers.get("x-request-id") ?? undefined);
    }
    return data as T;
  }

  /** POST /v1/actions/check — lock an idempotency key and evaluate policy. */
  check(input: CheckInput): Promise<CheckResponse> {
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
    });
    return this.request<CheckResponse>("POST", "/v1/actions/check", body);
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
  claim(actionId: string): Promise<ClaimResponse> {
    return this.request<ClaimResponse>("POST", `/v1/actions/${encodeURIComponent(actionId)}/claim`);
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
    const check = await this.check(input);

    if (check.status === "proceed") {
      return this.execute(check.action_id, check.commit_token, check.payload_hash, check, fn, options);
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
      claimed = await this.claim(actionId);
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
    return {
      status: "executed",
      executed: true,
      actionId,
      payloadHash,
      result: result as T,
      providerReceiptId: receipt.providerReceiptId,
      commit,
      rollbackToken: commit.rollback_token ?? null,
    };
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
