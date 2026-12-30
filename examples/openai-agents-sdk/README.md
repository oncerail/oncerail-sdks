# OpenAI Agents SDK + OnceRail

Drop-in guard for an OpenAI Agents SDK Stripe refund tool. `issueStripeRefund` checks OnceRail with the stable key `refund_<chargeId>` before Stripe is called, so retries refund a charge at most once. `refundTool.mjs` is plain ESM and runs on Node 20 with no npm installs.

| Check result | What the tool returns |
| --- | --- |
| `proceed` | Claims the action, calls Stripe once, commits `commit_token` + `payload_hash` + the Stripe refund id, returns `executed` |
| `duplicate` | Returns the original `providerReceiptId`; Stripe is not called again |
| `awaiting_approval` | Returns `actionId` and `approvalUrl` so your app can pause; Stripe is not called |
| `denied` | Returns `denied` with the policy reason; Stripe is not called |

After a human approves, call `resumeAfterApproval(actionId, { chargeId, amount })`. It claims the single-use commit token, refunds once, and commits. A `409` from claim returns `claim_conflict` and never refunds.

```js
import { tool } from "@openai/agents";
import { z } from "zod";
import { createRefundToolDefinition, createRefundGuard } from "./refundTool.mjs";

const refund = async ({ chargeId, amount }) => stripe.refunds.create({ charge: chargeId, amount: Math.round(amount * 100) });
const guard = createRefundGuard({ refund }); // client reads ONCERAIL_API_KEY

export const issueStripeRefund = tool({
  ...createRefundToolDefinition({ refund }),
  parameters: z.object({ chargeId: z.string(), amount: z.number(), currency: z.string().nullable() })
    .transform((v) => ({ ...v, currency: v.currency ?? "USD" })),
});

// Later, after GET /v1/actions/{actionId} reports "approved":
const done = await guard.resumeAfterApproval(actionId, { chargeId, amount });
```

The tool's `execute` returns a JSON string with `status`, so the model sees `awaiting_approval` and the approval URL instead of a refund.

```bash
(cd packages/oncerail-js && npm install && npm test)   # builds the SDK
node --test examples/openai-agents-sdk/test/*.test.mjs
```

The tests run a local mock HTTP OnceRail ledger and a fake Stripe function: no external network.
