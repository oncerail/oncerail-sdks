"""LangGraph-style Stripe refund tool guarded by OnceRail.

Drop `safe_stripe_refund` into a LangGraph tool. It checks OnceRail before Stripe is
called, so a retry, a redelivered message, or a second worker cannot refund the same
charge twice. Refunds that policy sends to a human pause with an approval URL; after
approval, `resume_after_approval` claims the single-use commit token, refunds once,
and commits the Stripe receipt.

Only the OnceRail Python SDK (standard library only) is required.
"""
from __future__ import annotations

import os
import sys
from typing import Any, Callable, Dict, Optional

try:  # Installed SDK (pip install oncerail).
    from oncerail import OnceRail, OnceRailError
except ImportError:  # Running from a checkout of oncerail-sdks.
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "packages", "oncerail-py"))
    from oncerail import OnceRail, OnceRailError

__all__ = ["safe_stripe_refund", "resume_after_approval", "PolicyDenied", "idempotency_key_for"]

AGENT_ID = "langgraph-refund-agent"

# refund_fn(charge_id, amount, currency) -> Stripe refund id (str), or a dict/object with "id".
RefundFn = Callable[[str, float, str], Any]


class PolicyDenied(Exception):
    """Raised by safe_stripe_refund(..., raise_on_denied=True) when OnceRail denies the refund."""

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


def safe_stripe_refund(
    client: OnceRail,
    charge_id: str,
    amount: float,
    currency: str = "USD",
    *,
    refund_fn: RefundFn,
    agent_id: str = AGENT_ID,
    raise_on_denied: bool = False,
) -> Dict[str, Any]:
    """Refund a charge at most once.

    Returns a dict with "status":
      executed          Stripe was called once and the receipt was committed.
      duplicate         This charge was already handled; "provider_receipt_id" is the original receipt.
      awaiting_approval Paused for a human. Carries "action_id" and "approval_url"; resume later.
      rejected          A human rejected the gated refund.
      denied            Policy denied the refund (raised as PolicyDenied if raise_on_denied).
    """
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
            # Approved while the graph was paused, and the retry re-entered the tool
            # instead of resume_after_approval. Nothing ran here; resume to claim and refund.
            out["resume_required"] = True
        return out

    if status == "awaiting_approval":
        return dict(
            base,
            status="awaiting_approval",
            interrupt=True,
            approval_id=check.get("approval_id"),
            approval_url=client.approval_url(check["action_id"]),
            expires_at=check.get("expires_at"),
            reason=check.get("policy_reason"),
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
        return dict(base, status="awaiting_approval", interrupt=True, approval_url=client.approval_url(action_id))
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
