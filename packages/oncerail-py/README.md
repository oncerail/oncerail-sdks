# oncerail

Python client for [OnceRail](https://oncerail.com), the action ledger for AI agents.

OnceRail sits around an agent's side effects (Stripe refunds, email sends, CRM updates, MCP tool calls):

1. **Check** locks the `idempotency_key` and applies policy: `proceed`, `duplicate`, `awaiting_approval`, or `denied`.
2. The agent claims the action with `claim(action_id)` and runs the provider call **only** after a successful claim (following `proceed` or a human approval).
3. **Commit** sends the `commit_token` returned by the claim, stores the provider receipt and burns that token. A successful commit returns a `rollback_token`.
4. **Rollback** records reversal proof with that `rollback_token`.

Zero runtime dependencies. Uses `urllib.request` and `json`. Python 3.8+.

## Install

```bash
# PyPI package oncerail is not published yet.
pip install https://oncerail.com/sdk/oncerail-0.1.2.tar.gz
# Source for both clients: https://oncerail.com/sdk/oncerail-sdks-src-0.1.2.tar.gz
```

Get an agent key and a separate approver key from the no-signup sandbox at [https://oncerail.com](https://oncerail.com) or from [https://oncerail.com/workspace](https://oncerail.com/workspace).

## Quickstart

```python
import os
from oncerail import OnceRail

rail = OnceRail(api_key=os.environ["ONCERAIL_API_KEY"])

def refund(ctx):
    r = stripe.Refund.create(charge="ch_123", amount=2500)
    return r.id  # provider receipt id

result = rail.run_once(
    refund,
    idempotency_key="refund_ch_123",
    agent_id="billing-agent",
    action_type="stripe.refund",
    target_ref="ch_123",
    summary="Refund $25.00",
    metadata={"amount": 25, "recipient_count": 1, "currency": "USD"},
)

if result["status"] == "executed":
    print("refunded", result["provider_receipt_id"])
elif result["status"] == "duplicate":
    print("already handled:", result["provider_receipt_id"])
elif result["status"] == "awaiting_approval":
    print("waiting for a human:", result["approval_url"])
else:
    print(result["status"], result.get("reason"))
```

## `run_once` outcomes

| `status` | `executed` | Meaning |
| --- | --- | --- |
| `executed` | True | Check returned `proceed` (or an approved action was resumed). `fn` ran and the receipt was committed. |
| `duplicate` | False | The key was already locked or committed. `fn` did not run. |
| `awaiting_approval` | False | Policy requires a human. `approval_url` is `https://oncerail.com/approvals/{action_id}`. |
| `denied` | False | Workspace policy denied the action. |
| `rejected` | False | A human rejected the gated action. |
| `approval_timeout` | False | `wait_for_approval` elapsed while still awaiting approval. |
| `approved_commit_token_required` | False | Approved, but claim did not return a `commit_token`. |

If `fn` raises, the exception propagates and, by default, nothing is committed. The lock stays held, so a retry with the same key is a `duplicate` rather than a second execution. Pass `commit_failure_on_error` only when the provider call definitely failed.

## Approvals and the commit token

Decisions require the **approver key**. Agent keys get HTTP 403. A decision or commit whose `payload_hash` does not match the locked action is rejected with HTTP 409 `payload_hash_mismatch`.

The decision response does not give the agent a `commit_token`. After a human approves, poll `GET /v1/actions/{id}` until `status` is `approved`. GET never returns the token. Then claim it once with the agent key:

```python
claimed = rail.claim(action_id)
# {"action_id", "status": "proceed", "commit_token", "payload_hash", "expires_at"}

rail.commit(
    claimed["action_id"],
    claimed["commit_token"],
    claimed["payload_hash"],
    "succeeded",
    provider_receipt_id,
)
```

`claim(action_id)` calls `POST /v1/actions/{id}/claim`. When `payload_hash` is omitted, the client loads the stored hash from `GET /v1/actions/{id}` and sends it. A second claim, or a claim before approval, returns HTTP 409.

`run_once` claims for you. If it waited and the action is `approved`, or a later check returns `duplicate` for an approved action that has not been claimed, it calls `claim`, runs `fn`, and commits. If claim returns 409, `fn` is not run and the result status is `duplicate`.

```python
result = rail.run_once(refund, wait_for_approval=120, **same_action)
```

Pass `commit_token=` only if you already hold a token and do not want the client to claim.

The same `claim(action_id)` method is on the async client:

```python
from oncerail import AsyncOnceRailClient

rail = AsyncOnceRailClient(api_key=os.environ["ONCERAIL_API_KEY"])
claimed = await rail.claim(action_id)
```

`OnceRailClient` is the sync client (same class as `OnceRail`).

To approve, use the approver key from a trusted approver process, never from the agent:

```python
rail.decide(action_id, "approved", "ops@example.com", payload_hash, os.environ["ONCERAIL_APPROVER_KEY"])
```

## Methods

| SDK | HTTP |
| --- | --- |
| `check(...)` | `POST /v1/actions/check` |
| `commit(action_id, commit_token, payload_hash, outcome, provider_receipt_id, ...)` | `POST /v1/actions/{id}/commit` |
| `rollback(action_id, rollback_token, ...)` | `POST /v1/actions/{id}/rollback` |
| `get_action(action_id)` | `GET /v1/actions/{id}` |
| `list_actions(limit=...)` | `GET /v1/actions` |
| `claim(action_id)` | `POST /v1/actions/{id}/claim` |
| `decide(action_id, decision, actor, payload_hash, approver_key)` | `POST /v1/actions/{id}/decision` |
| `wait_for_approval(action_id, ...)` | polls `GET /v1/actions/{id}` |
| `status()` | `GET /v1/status` |
| `run_once(fn, ...)` | check, optional poll, claim after approval, commit |

Auth is `Authorization: Bearer <agent_key>`. Optional `workspace_id` is sent as `X-OnceRail-Workspace`.

Responses are the API's JSON objects, unchanged.

## Errors

Non-2xx responses raise `OnceRailError` with `.status`, `.code`, `.body`, and `.request_id`.

## Develop

```bash
python3 -m unittest discover -s tests -v
```

API reference: [OpenAPI](https://oncerail.com/docs/openapi.json) · [llms.txt](https://oncerail.com/llms.txt)

## License

MIT
