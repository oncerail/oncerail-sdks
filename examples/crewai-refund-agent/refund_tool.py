"""CrewAI Stripe refund tool guarded by OnceRail.

Attach `OnceRailStripeRefundTool` to a CrewAI `Agent(tools=[...])`. Before Stripe is
called, the tool checks OnceRail with the stable key `refund_<charge_id>`, so a retry,
a re-run of the crew, or a second worker cannot refund the same charge twice.

  check -> proceed            Stripe refund -> commit the Stripe receipt
        -> duplicate          return the original receipt, Stripe is not called again
        -> awaiting_approval  return a pause payload with action_id + approval_url
        -> denied             return the policy denial (or raise PolicyDenied)

After a human approves, `resume_after_approval` claims the single-use commit token,
refunds once, and commits. A 409 from claim means another worker already claimed it:
Stripe is not called.

CrewAI is optional at import time: when it is not installed, the tool subclasses a
small duck-typed stand-in with the same `name`, `description`, `args_schema`, `_run`
and `run` surface. Only the OnceRail Python SDK (standard library only) is required.
"""
from __future__ import annotations

import json
import os
import sys
from typing import Any, Callable, Dict, Optional, Type

try:  # Installed SDK (pip install oncerail).
    from oncerail import OnceRail, OnceRailError
except ImportError:  # Running from a checkout of oncerail-sdks.
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "packages", "oncerail-py"))
    from oncerail import OnceRail, OnceRailError

__all__ = [
    "OnceRailStripeRefundTool",
    "StripeRefundInput",
    "resume_after_approval",
    "PolicyDenied",
    "idempotency_key_for",
    "HAS_CREWAI",
]

AGENT_ID = "crewai-refund-agent"

# refund_fn(charge_id, amount, currency) -> Stripe refund id (str), or a dict/object with "id".
RefundFn = Callable[[str, float, str], Any]


# ---------------------------------------------------------------- CrewAI BaseTool (optional)

try:  # CrewAI >= 0.x exposes tools here.
    from crewai.tools import BaseTool as _CrewBaseTool  # type: ignore
    HAS_CREWAI = True
except ImportError:
    try:
        from crewai import BaseTool as _CrewBaseTool  # type: ignore
        HAS_CREWAI = True
    except ImportError:
        _CrewBaseTool = None
        HAS_CREWAI = False

try:
    from pydantic import BaseModel, Field
except ImportError:  # pragma: no cover - pydantic ships with CrewAI
    BaseModel = None  # type: ignore
    Field = None  # type: ignore


class _DuckBaseTool:
    """Stand-in for crewai.tools.BaseTool when CrewAI is not installed."""

    name: str = ""
    description: str = ""
    args_schema: Any = None

    def __init__(self, **kwargs: Any):
        for key, value in kwargs.items():
            setattr(self, key, value)

    def run(self, *args: Any, **kwargs: Any) -> Any:
        return self._run(*args, **kwargs)

    def _run(self, *args: Any, **kwargs: Any) -> Any:  # pragma: no cover - overridden
        raise NotImplementedError


_BaseTool: Any = _CrewBaseTool if _CrewBaseTool is not None else _DuckBaseTool

if BaseModel is not None:

    class StripeRefundInput(BaseModel):  # type: ignore[misc]
        """Arguments the model fills in when it calls the refund tool."""

        charge_id: str = Field(..., description="Stripe charge id, e.g. ch_123")
        amount: float = Field(..., description="Refund amount in major units, e.g. 25 for $25.00")
        currency: str = Field("USD", description="ISO currency code. Defaults to USD.")

else:  # pragma: no cover

    class StripeRefundInput:  # type: ignore[no-redef]
        charge_id: str
        amount: float
        currency: str = "USD"


# ---------------------------------------------------------------- shared flow

class PolicyDenied(Exception):
    """Raised when OnceRail denies the refund and raise_on_denied is set."""

    def __init__(self, result: Dict[str, Any]):
        super().__init__(result.get("reason") or "OnceRail policy denied this refund.")
        self.result = result


def idempotency_key_for(charge_id: str) -> str:
    """Stable key: every retry for the same charge reuses it."""
    return "refund_%s" % charge_id


def _receipt_id(result: Any) -> str:
    if isinstance(result, str) and result:
        return result
    if isinstance(result, dict):
        rid = result.get("id") or result.get("provider_receipt_id")
    else:
        rid = getattr(result, "id", None)
    if isinstance(rid, str) and rid:
        return rid
    raise ValueError("refund_fn must return the Stripe refund id (a string, {'id': ...}, or an object with .id)")


def _execute_and_commit(
    client: OnceRail,
    refund_fn: RefundFn,
    *,
    action_id: str,
    commit_token: str,
    payload_hash: str,
    charge_id: str,
    amount: float,
    currency: str,
    via: str,
) -> Dict[str, Any]:
    # If Stripe raises, nothing is committed: the lock stays held, so a retry is a
    # duplicate instead of a second refund. Reconcile with Stripe before releasing it.
    provider_receipt_id = _receipt_id(refund_fn(charge_id, amount, currency))
    commit = client.commit(action_id, commit_token, payload_hash, "succeeded", provider_receipt_id)
    return {
        "status": "executed",
        "executed": True,
        "via": via,
        "action_id": action_id,
        "payload_hash": payload_hash,
        "provider_receipt_id": provider_receipt_id,
        "rollback_token": commit.get("rollback_token") if isinstance(commit, dict) else None,
    }


def _check_and_refund(
    client: OnceRail,
    charge_id: str,
    amount: float,
    currency: str,
    *,
    refund_fn: RefundFn,
    agent_id: str,
    raise_on_denied: bool,
) -> Dict[str, Any]:
    if not charge_id or not isinstance(amount, (int, float)) or isinstance(amount, bool) or amount <= 0:
        raise ValueError("issue_stripe_refund: charge_id and a positive amount are required.")
    key = idempotency_key_for(charge_id)
    check = client.check(
        idempotency_key=key,
        agent_id=agent_id,
        action_type="stripe.refund",
        target_ref=charge_id,
        summary="Refund %g %s for %s" % (amount, currency, charge_id),
        metadata={"amount": amount, "currency": currency, "recipient_count": 1},
    )
    status = check.get("status")
    base = {"executed": False, "action_id": check.get("action_id"), "payload_hash": check.get("payload_hash"), "idempotency_key": key}

    if status == "proceed":
        action_id = check["action_id"]
        try:
            claimed = client.claim(action_id)
        except OnceRailError as error:
            if error.status == 409:
                latest = client.get_action(action_id)
                return dict(
                    base,
                    status="claim_conflict",
                    action_status=latest.get("status"),
                    provider_receipt_id=latest.get("provider_receipt_id"),
                    reason="Commit token already claimed or not claimable; refund not executed.",
                )
            raise
        if not claimed.get("commit_token"):
            return dict(base, status="claim_conflict", reason="claim did not return a commit_token")
        return _execute_and_commit(
            client, refund_fn,
            action_id=action_id, commit_token=claimed["commit_token"], payload_hash=claimed.get("payload_hash") or check["payload_hash"],
            charge_id=charge_id, amount=amount, currency=currency, via="proceed",
        )

    if status == "duplicate":
        action_status = check.get("action_status")
        out = dict(base, status="duplicate", provider_receipt_id=check.get("provider_receipt_id"), action_status=action_status)
        if action_status == "rejected":
            out["status"] = "rejected"
        elif action_status == "approved":
            # Approved while the crew was paused, and the agent called the tool again
            # instead of resume_after_approval. Nothing ran here; resume to claim and refund.
            out["resume_required"] = True
        return out

    if status == "awaiting_approval":
        return dict(
            base,
            status="awaiting_approval",
            paused=True,
            approval_id=check.get("approval_id"),
            approval_url=client.approval_url(check["action_id"]),
            expires_at=check.get("expires_at"),
            reason=check.get("policy_reason"),
            next_step="Wait for a human decision, then call resume_after_approval with this action_id.",
        )

    if status == "denied":
        out = dict(base, status="denied", reason=check.get("policy_reason") or "Denied by OnceRail policy.")
        if raise_on_denied:
            raise PolicyDenied(out)
        return out

    raise OnceRailError("Unexpected check status: %r" % status, 200, check)


def resume_after_approval(
    client: OnceRail,
    action_id: str,
    charge_id: str,
    amount: float,
    currency: str = "USD",
    *,
    refund_fn: RefundFn,
) -> Dict[str, Any]:
    """Continue a paused refund after a human decision.

    Reads the action, and only when it is approved claims the single-use commit token,
    calls Stripe once, and commits the receipt. A 409 from claim means another worker
    already claimed the token (or it is not claimable): Stripe is not called.
    """
    action = client.get_action(action_id)
    st = action.get("status")
    base = {"executed": False, "action_id": action_id, "payload_hash": action.get("payload_hash")}

    if st == "awaiting_approval":
        return dict(base, status="awaiting_approval", paused=True, approval_url=client.approval_url(action_id))
    if st == "rejected":
        return dict(base, status="rejected", reason="A human rejected this refund.")
    if st == "denied":
        return dict(base, status="denied", reason=action.get("policy_reason") or "Denied by OnceRail policy.")

    approved = st == "approved" or (st == "locked" and action.get("policy_decision") == "awaiting_approval")
    if not approved:
        # committed, failed, rolled_back, expired, or an in-flight lock held by another worker.
        return dict(base, status="duplicate", action_status=st, provider_receipt_id=action.get("provider_receipt_id"))

    try:
        claimed = client.claim(action_id)
    except OnceRailError as error:
        if error.status == 409:
            latest = client.get_action(action_id)
            return dict(
                base,
                status="claim_conflict",
                action_status=latest.get("status"),
                provider_receipt_id=latest.get("provider_receipt_id"),
                reason="Commit token already claimed or not claimable; refund not executed again.",
            )
        raise
    if not claimed.get("commit_token"):
        return dict(base, status="claim_conflict", reason="claim did not return a commit_token")

    return _execute_and_commit(
        client, refund_fn,
        action_id=action_id,
        commit_token=claimed["commit_token"],
        payload_hash=claimed.get("payload_hash") or action["payload_hash"],
        charge_id=charge_id, amount=amount, currency=currency, via="approval",
    )


# ---------------------------------------------------------------- CrewAI tool

class OnceRailStripeRefundTool(_BaseTool):
    """CrewAI tool: refund a Stripe charge at most once, with human approval for gated amounts.

    ```python
    from crewai import Agent
    tool = OnceRailStripeRefundTool(refund_fn=stripe_refund)  # client reads ONCERAIL_API_KEY
    agent = Agent(role="Billing", goal="Refund customers safely", backstory="...", tools=[tool])
    ```

    `_run` returns a JSON string so the model sees `status` (`executed`, `duplicate`,
    `awaiting_approval`, `rejected`, `denied`). Use `execute` to get the dict instead.
    """

    name: str = "issue_stripe_refund"
    description: str = (
        "Refund a Stripe charge at most once. Retries return the original refund receipt. "
        "Large refunds pause for human approval and return an approval URL instead of refunding. "
        "Never call this tool again for a charge whose result was awaiting_approval."
    )
    args_schema: Type[Any] = StripeRefundInput

    def __init__(
        self,
        refund_fn: Optional[RefundFn] = None,
        client: Optional[OnceRail] = None,
        *,
        agent_id: str = AGENT_ID,
        raise_on_denied: bool = False,
        **kwargs: Any,
    ):
        if refund_fn is None or not callable(refund_fn):
            raise ValueError("OnceRailStripeRefundTool: refund_fn(charge_id, amount, currency) is required.")
        super().__init__(**kwargs)
        # object.__setattr__ works whether BaseTool is a pydantic model or the duck-typed stand-in.
        object.__setattr__(self, "_rail", client if client is not None else OnceRail())
        object.__setattr__(self, "_refund_fn", refund_fn)
        object.__setattr__(self, "_agent_id", agent_id)
        object.__setattr__(self, "_raise_on_denied", raise_on_denied)

    @property
    def client(self) -> OnceRail:
        return self._rail  # type: ignore[attr-defined]

    def execute(self, charge_id: str, amount: float, currency: str = "USD") -> Dict[str, Any]:
        """Run the guarded refund and return the result dict."""
        return _check_and_refund(
            self._rail, charge_id, float(amount), currency or "USD",  # type: ignore[attr-defined]
            refund_fn=self._refund_fn, agent_id=self._agent_id, raise_on_denied=self._raise_on_denied,  # type: ignore[attr-defined]
        )

    def resume_after_approval(self, action_id: str, charge_id: str, amount: float, currency: str = "USD") -> Dict[str, Any]:
        """Claim, refund, and commit a refund that a human has approved."""
        return resume_after_approval(
            self._rail, action_id, charge_id, float(amount), currency or "USD", refund_fn=self._refund_fn,  # type: ignore[attr-defined]
        )

    def _run(self, charge_id: str, amount: float, currency: str = "USD") -> str:
        return json.dumps(self.execute(charge_id, amount, currency), sort_keys=True)
