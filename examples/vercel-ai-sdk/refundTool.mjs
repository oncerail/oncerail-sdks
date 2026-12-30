/**
 * Vercel AI SDK tool wrapper: Stripe refund guarded by OnceRail.
 *
 * Plain ESM JavaScript, runnable on Node 20 with no npm installs. It uses the
 * @oncerail/sdk client from this repo (packages/oncerail-js/dist, built by
 * `npm test` in that package) or the installed package when present.
 *
 * Flow for issueStripeRefund:
 *   check(idempotency_key = "refund_<chargeId>")
 *   proceed           -> claim -> Stripe refund -> commit(commit_token, payload_hash, provider receipt)
 *   duplicate         -> return the original receipt, Stripe is not called again
 *   awaiting_approval -> return actionId + approvalUrl so the run can pause
 *   denied            -> return the policy denial, Stripe is not called
 * After a human approves, resumeAfterApproval(actionId) claims the single-use
 * commit token, refunds once, and commits. A 409 on claim never refunds.
 */
import { existsSync } from "node:fs";

async function loadSdk() {
  const local = new URL("../../packages/oncerail-js/dist/index.js", import.meta.url);
  if (existsSync(local)) return import(local.href);
  return import("@oncerail/sdk");
}

const sdk = await loadSdk();
export const { OnceRail, OnceRailError } = sdk;
/** Alias matching the name used in the OnceRail docs. */
export const OnceRailClient = sdk.OnceRail;

export const TOOL_NAME = "issueStripeRefund";
export const TOOL_DESCRIPTION =
  "Refund a Stripe charge at most once. Retries return the original refund receipt. " +
  "Large refunds pause for human approval and return an approval URL instead of refunding.";

/** JSON Schema for the tool parameters (use it directly, or mirror it with zod). */
export const TOOL_PARAMETERS = {
  type: "object",
  properties: {
    chargeId: { type: "string", description: "Stripe charge id, e.g. ch_123" },
    amount: { type: "number", description: "Refund amount in major units, e.g. 25 for $25.00" },
    currency: { type: "string", description: "ISO currency code. Defaults to USD." },
  },
  required: ["chargeId", "amount"],
  additionalProperties: false,
};

export function idempotencyKeyFor(chargeId) {
  return `refund_${chargeId}`;
}

function receiptId(result) {
  if (typeof result === "string" && result) return result;
  if (result && typeof result === "object" && typeof result.id === "string" && result.id) return result.id;
  throw new Error("refund() must return the Stripe refund id (a string or an object with an id).");
}

function isApproved(action) {
  return action.status === "approved" || (action.status === "locked" && action.policy_decision === "awaiting_approval");
}

async function executeAndCommit(client, refund, { actionId, commitToken, payloadHash, chargeId, amount, currency, via }) {
  // If Stripe throws, nothing is committed: the lock stays held and a retry is a
  // duplicate instead of a second refund. Reconcile with Stripe before releasing it.
  const providerReceiptId = receiptId(await refund({ chargeId, amount, currency, idempotencyKey: idempotencyKeyFor(chargeId) }));
  const commit = await client.commit(actionId, {
    commitToken,
    payloadHash,
    outcome: "succeeded",
    providerReceiptId,
  });
  return {
    status: "executed",
    executed: true,
    via,
    actionId,
    payloadHash,
    providerReceiptId,
    rollbackToken: commit?.rollback_token ?? null,
  };
}

/**
 * Create the refund logic bound to a OnceRail client and a Stripe refund function.
 *
 * @param {object} options
 * @param {InstanceType<typeof OnceRail>} [options.client] Defaults to OnceRail({ apiKey: process.env.ONCERAIL_API_KEY }).
 * @param {(input: {chargeId: string, amount: number, currency: string, idempotencyKey: string}) => Promise<string|{id: string}>|string|{id: string}} options.refund
 * @param {string} [options.agentId]
 */
export function createRefundGuard({ client, refund, agentId = "vercel-ai-sdk-refund-agent" } = {}) {
  if (typeof refund !== "function") throw new Error("createRefundGuard: refund function is required.");
  const rail = client ?? new OnceRail({});

  async function issueStripeRefund({ chargeId, amount, currency = "USD" }) {
    if (!chargeId || typeof amount !== "number" || !(amount > 0)) {
      throw new Error("issueStripeRefund: chargeId and a positive amount are required.");
    }
    const idempotencyKey = idempotencyKeyFor(chargeId);
    const check = await rail.check({
      idempotencyKey,
      agentId,
      actionType: "stripe.refund",
      targetRef: chargeId,
      summary: `Refund ${amount} ${currency} for ${chargeId}`,
      metadata: { amount, currency, recipient_count: 1 },
    });
    const base = { executed: false, actionId: check.action_id, payloadHash: check.payload_hash, idempotencyKey };

    switch (check.status) {
      case "proceed": {
        let claimed;
        try {
          claimed = await rail.claim(check.action_id);
        } catch (error) {
          if (error instanceof OnceRailError && error.status === 409) {
            const latest = await rail.getAction(check.action_id);
            return {
              ...base,
              status: "claim_conflict",
              actionStatus: latest.status,
              providerReceiptId: latest.provider_receipt_id ?? null,
              reason: "Commit token already claimed or not claimable; refund not executed.",
            };
          }
          throw error;
        }
        if (!claimed?.commit_token) return { ...base, status: "claim_conflict", reason: "claim did not return a commit_token" };
        return executeAndCommit(rail, refund, {
          actionId: check.action_id,
          commitToken: claimed.commit_token,
          payloadHash: claimed.payload_hash ?? check.payload_hash,
          chargeId,
          amount,
          currency,
          via: "proceed",
        });
      }
      case "duplicate": {
        const out = {
          ...base,
          status: check.action_status === "rejected" ? "rejected" : "duplicate",
          actionStatus: check.action_status,
          providerReceiptId: check.provider_receipt_id ?? null,
        };
        // Approved while paused, and the agent called the tool again instead of resuming.
        if (check.action_status === "approved") out.resumeRequired = true;
        return out;
      }
      case "awaiting_approval":
        return {
          ...base,
          status: "awaiting_approval",
          approvalId: check.approval_id,
          approvalUrl: rail.approvalUrl(check.action_id),
          expiresAt: check.expires_at,
          reason: check.policy_reason,
        };
      case "denied":
        return { ...base, status: "denied", reason: check.policy_reason ?? "Denied by OnceRail policy." };
      default:
        throw new OnceRailError(`Unexpected check status: ${check.status}`, 200, check);
    }
  }

  async function resumeAfterApproval(actionId, { chargeId, amount, currency = "USD" }) {
    const action = await rail.getAction(actionId);
    const base = { executed: false, actionId, payloadHash: action.payload_hash };

    if (action.status === "awaiting_approval") {
      return { ...base, status: "awaiting_approval", approvalUrl: rail.approvalUrl(actionId) };
    }
    if (action.status === "rejected") return { ...base, status: "rejected", reason: "A human rejected this refund." };
    if (action.status === "denied") return { ...base, status: "denied", reason: action.policy_reason ?? "Denied by OnceRail policy." };
    if (!isApproved(action)) {
      return { ...base, status: "duplicate", actionStatus: action.status, providerReceiptId: action.provider_receipt_id ?? null };
    }

    let claimed;
    try {
      claimed = await rail.claim(actionId);
    } catch (error) {
      if (error instanceof OnceRailError && error.status === 409) {
        const latest = await rail.getAction(actionId);
        return {
          ...base,
          status: "claim_conflict",
          actionStatus: latest.status,
          providerReceiptId: latest.provider_receipt_id ?? null,
          reason: "Commit token already claimed or not claimable; refund not executed again.",
        };
      }
      throw error;
    }
    if (!claimed?.commit_token) return { ...base, status: "claim_conflict", reason: "claim did not return a commit_token" };

    return executeAndCommit(rail, refund, {
      actionId,
      commitToken: claimed.commit_token,
      payloadHash: claimed.payload_hash ?? action.payload_hash,
      chargeId,
      amount,
      currency,
      via: "approval",
    });
  }

  return { client: rail, issueStripeRefund, resumeAfterApproval };
}

/**
 * Build the object passed to the Vercel AI SDK `tool()`.
 *
 *   import { generateText, tool } from "ai";
 *   const issueStripeRefund = tool(createRefundTool({ refund }));
 *   await generateText({ model, tools: { issueStripeRefund }, prompt });
 *
 * `parameters` is a JSON Schema object. Pass `parameters` to supply a zod schema
 * instead (AI SDK 5 names this field `inputSchema`; pass it as `inputSchema` too).
 * The execute result is the result object, which the AI SDK returns to the model.
 */
export function createRefundTool(options = {}) {
  const guard = createRefundGuard(options);
  const definition = {
    description: TOOL_DESCRIPTION,
    parameters: options.parameters ?? TOOL_PARAMETERS,
    execute: async (input) => guard.issueStripeRefund(input ?? {}),
    guard,
  };
  if (options.inputSchema !== undefined) {
    delete definition.parameters;
    definition.inputSchema = options.inputSchema;
  }
  return definition;
}
