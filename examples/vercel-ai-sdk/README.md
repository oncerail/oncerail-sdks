# Vercel AI SDK + OnceRail

Drop-in guard for a Vercel AI SDK Stripe refund tool. It checks OnceRail with the stable key `refund_<chargeId>` before Stripe is called, so retries refund a charge at most once. Plain ESM, runs on Node 20 with no npm installs.

| Check result | What `execute` returns |
| --- | --- |
| `proceed` | Claims the action, calls Stripe once, commits the Stripe refund id, returns `executed` |
| `duplicate` | Returns the original `providerReceiptId`; Stripe is not called again |
| `awaiting_approval` | Returns `actionId` and `approvalUrl` so your app can pause; Stripe is not called |
| `denied` | Returns `denied` with the policy reason; Stripe is not called |

After a human approves, `resumeAfterApproval` claims the single-use commit token, refunds once, and commits. A `409` from claim returns `claim_conflict` and never refunds.

```js
import { generateText, tool } from "ai";
import { createRefundTool } from "./refundTool.mjs";

const refundTool = createRefundTool({ refund }); // refund calls Stripe; client reads ONCERAIL_API_KEY
await generateText({ model, tools: { issueStripeRefund: tool(refundTool) }, prompt: "Refund ch_123 for $25" });

// Later, after GET /v1/actions/{actionId} reports "approved":
const done = await refundTool.guard.resumeAfterApproval(actionId, { chargeId: "ch_123", amount: 25 });
```

```bash
(cd packages/oncerail-js && npm install && npm test) && node --test examples/vercel-ai-sdk/test/*.test.mjs
```
