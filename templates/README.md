# n8n templates

## Stripe refund guardrail

[`n8n-stripe-refund-guardrail.json`](n8n-stripe-refund-guardrail.json) is an n8n workflow that puts [OnceRail](https://oncerail.com) in front of a Stripe refund. A webhook retry, a queue redelivery, or an AI Agent tool calling twice cannot refund the same charge twice, and refunds that policy sends to a human wait for approval before Stripe is called.

### Import

1. In n8n, open **Workflows**, choose **Import from File**, and select `n8n-stripe-refund-guardrail.json`.
2. Set these environment variables on the n8n host:
   - `ONCERAIL_AGENT_KEY`: the workspace **agent** key (`oak_...`). Mint a sandbox workspace with `POST https://oncerail.com/v1/sandbox/session`, or use the workspace page. Do not use the approver key (`ovk_...`); agent calls never approve anything.
   - `STRIPE_SECRET_KEY`: a Stripe secret or restricted key with permission to create refunds. Use a test-mode key first.
3. n8n blocks `$env` in expressions when `N8N_BLOCK_ENV_ACCESS_IN_NODE=true`. If the HTTP Request nodes fail with "access to env vars denied", set `N8N_BLOCK_ENV_ACCESS_IN_NODE=false`, or replace the `Authorization` header expressions with n8n Header Auth credentials.
4. Activate the workflow and send a request:

```bash
curl -sS -X POST https://<your-n8n-host>/webhook/oncerail-stripe-refund \
  -H 'content-type: application/json' \
  -d '{ "charge_id": "ch_123", "amount": 25, "currency": "USD", "reason": "requested_by_customer" }'
```

`amount` is in major units (`25` means $25.00), matching OnceRail metadata. The Stripe node converts it to the smallest currency unit (`amount * 100`), which assumes a two-decimal currency such as USD, EUR, or GBP.

The **Refund Request** webhook is the trigger. To drive the flow from an AI Agent tool or an earlier node instead, pass an item with the same fields (`charge_id`, `amount`, `currency`, `reason`) into **Normalize Input**.

### What the workflow does

1. **Normalize Input** reads `charge_id`, `amount`, `currency`, and `reason` from the webhook body (or from a direct item) and rejects requests without a charge id or a positive amount.
2. **OnceRail Check** calls `POST https://oncerail.com/v1/actions/check` with `Authorization: Bearer {{ $env.ONCERAIL_AGENT_KEY }}` and the stable idempotency key `refund_<charge_id>`. OnceRail locks that key under a unique constraint per workspace, so concurrent retries cannot both get `proceed`.
3. **Route on status** switches on the check `status`:

| Check status | Branch | Result |
| --- | --- | --- |
| `proceed` | **OnceRail Claim (auto)** calls `POST /v1/actions/{action_id}/claim` with the `payload_hash` returned by check. Only if **Claim won? (auto)** sees a successful claim does the workflow continue to **Stripe Refund** (`POST https://api.stripe.com/v1/refunds`, with Stripe `Idempotency-Key: oncerail_<action_id>`), then **OnceRail Commit** | `POST /v1/actions/{action_id}/commit` with `commit_token`, `payload_hash`, `outcome`, and `provider_receipt_id` (the Stripe refund id `re_...`). Responds `200` with the receipt. If Stripe returns an error, the commit records `outcome: "failed"`. |
| `proceed`, claim failed | **Respond: claim lost** | Responds `409`. Stripe is not called. |
| `duplicate` | **Existing receipt (no second refund)** | Stripe is not called. Responds `200` with the original `action_id`, `action_status`, and `provider_receipt_id`. |
| `awaiting_approval` | **Approval pending (link for human)** | Responds `202` immediately with `approval_url` (`https://oncerail.com/approvals/<action_id>`) and the `payload_hash`. The workflow then waits 30 seconds between polls of `GET /v1/actions/{action_id}` until the action is `approved`, `rejected`, or the approval expires. |
| `denied` | **Log policy denial** | Stops without calling Stripe and responds `403` with `policy_reason`. |
| anything else | **Respond: unexpected status** | Responds `502` and does not call Stripe. |

### Approval branch

- A human approves or rejects at the approval URL using the separate **approver** key. The agent key cannot decide: `POST /v1/actions/{id}/decision` with the agent key returns `403`.
- The approval is bound to the `payload_hash` returned by check. If the amount or other hashed parameters change, the decision or commit is rejected with `409 payload_hash_mismatch`.
- After approval, **OnceRail Claim** calls `POST /v1/actions/{action_id}/claim` with the agent key and the `payload_hash` returned by check. It returns the single-use `commit_token`. A second or concurrent claim returns `409`; **Claim won?** then routes to **Log claim lost (409)** and does not refund.
- The winning claim continues to **Stripe Refund (approved)** and **OnceRail Commit (approved)**, which commits the claimed `commit_token` and `payload_hash`.
- If the approval is rejected or expires, **Log rejected or expired** stops the workflow without refunding.
- The caller already received the `202` response, so the approval branch writes its result to the execution log instead of responding again. Inspect it in n8n **Executions**, or fetch `GET /v1/actions/{action_id}`.

### Notes

- The idempotency key is `refund_<charge_id>`, so one charge gets one refund through this workflow. If you intentionally allow several partial refunds on one charge, add a stable per-refund suffix, and keep that suffix identical across retries.
- If the workflow crashes after Stripe succeeds and before commit, the OnceRail lock stays held. A retry with the same key returns `duplicate` instead of issuing a second refund. Check the action with `GET /v1/actions/{action_id}` before deciding what to do.
- Waiting executions are persisted by n8n. If n8n restarts while an approval is pending, the execution resumes according to your n8n configuration.

Docs: [https://oncerail.com/docs](https://oncerail.com/docs) · n8n guide: [https://oncerail.com/use-cases/n8n-ai-agent-guardrails](https://oncerail.com/use-cases/n8n-ai-agent-guardrails)
