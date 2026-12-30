# CrewAI refund agent + OnceRail

Drop-in guard for a CrewAI Stripe refund tool. `OnceRailStripeRefundTool` checks OnceRail with the stable key `refund_<charge_id>` before Stripe is called, so retries refund a charge at most once.

| Check result | What the tool returns (JSON string from `_run`) |
| --- | --- |
| `proceed` | Claims the action, calls Stripe once, commits the Stripe refund id, returns `executed` |
| `duplicate` | Returns the original `provider_receipt_id`; Stripe is not called again |
| `awaiting_approval` | Pause payload with `action_id` and `approval_url`; Stripe is not called |
| `denied` | `denied` with the policy reason (or raises `PolicyDenied` if `raise_on_denied=True`) |

After a human approves, `resume_after_approval` claims the single-use commit token, refunds once, and commits. A `409` from claim returns `claim_conflict` and never refunds.

```python
from crewai import Agent
from refund_tool import OnceRailStripeRefundTool

refund_tool = OnceRailStripeRefundTool(refund_fn=stripe_refund)  # client reads ONCERAIL_API_KEY
agent = Agent(role="Billing", goal="Refund customers safely", backstory="Handles Stripe refunds.", tools=[refund_tool])

# Later, after GET /v1/actions/{action_id} reports "approved":
done = refund_tool.resume_after_approval(action_id, "ch_123", 250)
```

```bash
python3 -m unittest discover -s examples/crewai-refund-agent -v
```
