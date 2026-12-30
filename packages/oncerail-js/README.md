# @oncerail/sdk

TypeScript/JavaScript client for [OnceRail](https://oncerail.com), the action ledger for AI agents.

OnceRail sits around an agent's side effects (Stripe refunds, email sends, CRM updates, MCP tool calls):

1. **Check** locks the `idempotency_key` and applies policy: `proceed`, `duplicate`, `awaiting_approval`, or `denied`.
2. The agent claims the action with `claim(actionId)` and runs the provider call **only** after a successful claim (following `proceed` or a human approval).
3. **Commit** sends the `commit_token` returned by the claim, stores the provider receipt and burns that token. A successful commit returns a `rollback_token`.
4. **Rollback** records reversal proof with that `rollback_token`.

Zero runtime dependencies. Uses native `fetch` (Node 18+, Deno, Bun, modern browsers and edge runtimes).

## Install

```bash
# npm package @oncerail/sdk is not published yet.
npm install https://oncerail.com/sdk/oncerail-sdk-0.1.2.tgz
# Source for both clients: https://oncerail.com/sdk/oncerail-sdks-src-0.1.2.tar.gz
```

Get an agent key and a separate approver key from the no-signup sandbox at [https://oncerail.com](https://oncerail.com) or from [https://oncerail.com/workspace](https://oncerail.com/workspace).

## Quickstart

```ts
import { OnceRail } from "@oncerail/sdk";

const rail = new OnceRail({ apiKey: process.env.ONCERAIL_API_KEY! });

const result = await rail.runOnce(
  {
    idempotencyKey: "refund_ch_123",
    agentId: "billing-agent",
    actionType: "stripe.refund",
    targetRef: "ch_123",
    summary: "Refund $25.00",
    metadata: { amount: 25, recipient_count: 1, currency: "USD" },
  },
  async () => {
    const refund = await stripe.refunds.create({ charge: "ch_123", amount: 2500 });
    return refund; // { id: "re_..." } is used as the provider receipt
  },
);

switch (result.status) {
  case "executed":
    console.log("refunded", result.providerReceiptId, "rollback token", result.rollbackToken);
    break;
  case "duplicate":
    console.log("already handled, original receipt:", result.providerReceiptId);
    break;
  case "awaiting_approval":
    console.log("waiting for a human:", result.approvalUrl);
    break;
  case "denied":
  case "rejected":
    console.log("not allowed:", result.reason);
    break;
}
```

## `runOnce` outcomes

| `status` | `executed` | Meaning |
| --- | --- | --- |
| `executed` | true | Check returned `proceed` (or an approved action was resumed). `fn` ran and the receipt was committed. |
| `duplicate` | false | The key was already locked or committed. `fn` did not run. `providerReceiptId` is the original receipt (null if the original has not committed yet). |
| `awaiting_approval` | false | Policy requires a human. `fn` did not run. `approvalUrl` is `https://oncerail.com/approvals/{action_id}`. |
| `denied` | false | Workspace policy denied the action (for example `billing.delete_account` in the sandbox). |
| `rejected` | false | A human rejected the gated action. |
| `approval_timeout` | false | `waitForApprovalMs` elapsed while still awaiting approval. |
| `approved_commit_token_required` | false | The action was approved, but claim did not return a `commit_token`. |

The callback may return a receipt id string, `{ providerReceiptId, rollbackUrl?, rollbackPayload? }`, or an object with a string `id` (Stripe-style).

If the callback throws, the error is rethrown and, by default, nothing is committed. The lock stays held, so a retry with the same key comes back as `duplicate` instead of running the side effect again. Pass `commitFailureOnError` only when you know the provider call definitely failed.

## Approvals and the commit token

Approvals are bound to the canonical `payload_hash`. A decision or commit whose hash does not match the locked action is rejected with HTTP 409 `payload_hash_mismatch`.

Decisions require the **approver key**. Agent keys get HTTP 403. The decision response does not give the agent a `commit_token`.

After a human approves, the agent polls `GET /v1/actions/{id}` until `status` is `approved`. GET never returns `commit_token`. The agent then claims a single-use token:

```ts
const claimed = await rail.claim(actionId);
// { action_id, status: "proceed", commit_token, payload_hash, expires_at }

if (claimed.status === "proceed") {
  const refund = await stripe.refunds.create({ charge: "ch_123", amount: 25000 });
  await rail.commit(claimed.action_id, {
    commitToken: claimed.commit_token,
    payloadHash: claimed.payload_hash,
    outcome: "succeeded",
    providerReceiptId: refund.id,
  });
}
```

`claim(actionId)` calls `POST /v1/actions/{id}/claim` with the agent key. When `payloadHash` is omitted, the client loads the stored `payload_hash` from `GET /v1/actions/{id}` and sends it. A second claim, or a claim before approval, returns HTTP 409.

`runOnce` does this claim for you. If it waited and the action is `approved`, or a later check returns `duplicate` for an approved action that has not been claimed, it calls `claim` and then runs the callback and commits. If the claim returns 409 (already claimed, or not claimable), the callback is not run and the result status is `duplicate`.

```ts
// Wait for the human, then claim and commit.
const result = await rail.runOnce(input, doRefund, { waitForApprovalMs: 120000 });

// Or retry later, after approval, with the same idempotency key.
const later = await rail.runOnce(input, doRefund);
```

Pass `commitToken` only if you already hold a token and do not want the SDK to claim.

To approve from a trusted approver process (never from the agent):

```ts
await rail.decide(
  actionId,
  { decision: "approved", actor: "ops@example.com", payloadHash },
  process.env.ONCERAIL_APPROVER_KEY!,
);
```

## Methods

| SDK | HTTP |
| --- | --- |
| `check(input)` | `POST /v1/actions/check` |
| `commit(actionId, input)` | `POST /v1/actions/{id}/commit` |
| `rollback(actionId, input)` | `POST /v1/actions/{id}/rollback` |
| `getAction(actionId)` | `GET /v1/actions/{id}` |
| `listActions({ limit })` | `GET /v1/actions` |
| `claim(actionId)` | `POST /v1/actions/{id}/claim` |
| `decide(actionId, input, approverKey)` | `POST /v1/actions/{id}/decision` |
| `waitForApproval(actionId, opts)` | polls `GET /v1/actions/{id}` |
| `status()` | `GET /v1/status` |
| `runOnce(input, fn, opts)` | check, optional poll, claim after approval, commit |

Auth is `Authorization: Bearer <agent_key>`. Optional `workspaceId` is sent as `X-OnceRail-Workspace` and must match the key's workspace.

Inputs use camelCase and are sent as the API's snake_case fields: `idempotencyKey`, `agentId`, `actionType`, `targetRef`, `summary`, `metadata` (`amount`, `recipient_count`, `currency`, `environment`), optional `payload` (hashed and discarded) and optional `payloadHash`.

Responses are returned exactly as the API sends them (snake_case).

### Manual check / commit

```ts
const check = await rail.check({
  idempotencyKey: "refund_ch_123",
  agentId: "billing-agent",
  actionType: "stripe.refund",
  targetRef: "ch_123",
  summary: "Refund $25.00",
  metadata: { amount: 25, recipient_count: 1, currency: "USD" },
});

if (check.status === "proceed") {
  const claimed = await rail.claim(check.action_id, { payloadHash: check.payload_hash });
  const refund = await stripe.refunds.create({ charge: "ch_123", amount: 2500 });
  const committed = await rail.commit(check.action_id, {
    commitToken: claimed.commit_token,
    payloadHash: check.payload_hash,
    outcome: "succeeded",
    providerReceiptId: refund.id,
  });
  // committed.rollback_token
}

const receipt = await rail.getAction(check.action_id!);
console.log(receipt.hash_chain_valid, receipt.audit_events.map((e) => e.event_type));
```

### Rollback

```ts
await rail.rollback(actionId, {
  rollbackToken,
  reversalProof: "re_rollback_9k2",
  actor: "billing-agent",
});
```

## Errors

Non-2xx responses throw `OnceRailError` with `status`, `code` (the API `error` field), `body`, and `requestId`.

Observed codes include `unauthorized` (401), `forbidden` (403), `invalid_request` (400), `payload_hash_mismatch` (409), `already_committed` (409), `invalid_state` (409), `commit_token_invalid` (409), `rollback_token_invalid` (403), and `not_found` (404).

## Develop

```bash
npm install
npm test
```

API reference: [OpenAPI](https://oncerail.com/docs/openapi.json) · [llms.txt](https://oncerail.com/llms.txt) · [MCP manifest](https://oncerail.com/.well-known/mcp.json)

## License

MIT
