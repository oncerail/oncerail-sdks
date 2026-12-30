# LangGraph refund agent + OnceRail

Drop-in guard for a LangGraph Stripe refund tool. `safe_stripe_refund` checks OnceRail with the stable key `refund_<charge_id>` before Stripe is called, so retries and parallel workers refund a charge at most once.

| Check result | What the tool returns |
| --- | --- |
| `proceed` | Claims the action, calls Stripe once, commits `commit_token` + `payload_hash` + the Stripe refund id, returns `executed` |
| `duplicate` | Returns the original `provider_receipt_id`; Stripe is not called again |
| `awaiting_approval` | Returns `interrupt: true`, `action_id`, and `approval_url`; Stripe is not called |
| `denied` | Returns `denied` with the policy reason (or raises `PolicyDenied` with `raise_on_denied=True`) |

After a human approves, call `resume_after_approval(client, action_id, charge_id, amount, refund_fn=...)`. It reads the action, claims the single-use commit token, refunds once, and commits. A `409` from claim returns `claim_conflict` and never refunds.

```python
from langgraph.types import interrupt, Command
from oncerail import OnceRail
from refund_tool import safe_stripe_refund, resume_after_approval

rail = OnceRail()  # reads ONCERAIL_API_KEY (workspace agent key)

def refund_node(state):
    args = (rail, state["charge_id"], state["amount"])
    result = safe_stripe_refund(*args, refund_fn=stripe_refund)  # your Stripe call, returns the refund id
    if result["status"] == "awaiting_approval" or result.get("resume_required"):
        interrupt({"action_id": result["action_id"], "approval_url": result.get("approval_url")})
        result = resume_after_approval(rail, result["action_id"], state["charge_id"], state["amount"], refund_fn=stripe_refund)
    return {"refund": result}
```

Resume the paused graph with `graph.invoke(Command(resume=True), config)` once `GET /v1/actions/{action_id}` reports `approved`. To expose the refund as a model-callable tool instead, wrap `safe_stripe_refund` in `@tool` and add it to a `ToolNode`; the tool result tells the model when a refund is waiting for approval.

```bash
python3 -m unittest discover -s examples/langgraph-refund-agent -v
```

The tests run a local mock OnceRail ledger and a fake Stripe function: no network, no pip installs, no LangGraph install.
