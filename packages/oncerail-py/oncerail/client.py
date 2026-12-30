"""OnceRail client. Zero runtime dependencies (urllib + json).

Field names, headers and status values follow https://oncerail.com/docs/openapi.json.
"""
from __future__ import annotations

import json
import logging
import os
import socket
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Dict, Optional

__all__ = [
    "OnceRail", "OnceRailClient", "AsyncOnceRailClient", "OnceRailError", "OnceRailUnavailableError",
    "DEFAULT_BASE_URL", "DEFAULT_TIMEOUT_SECONDS",
]

#: Default per-request timeout budget in seconds.
DEFAULT_TIMEOUT_SECONDS = 5.0

_logger = logging.getLogger("oncerail")

DEFAULT_BASE_URL = "https://oncerail.com"
VERSION = "0.1.2"

_LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})
_SENSITIVE_HEADERS = frozenset({"authorization", "x-oncerail-key"})


def _validate_base_url(base_url: str) -> str:
    """Require https:// for base_url.

    Plain http:// is allowed only for local development against localhost,
    127.0.0.1 or [::1], so the API key is never sent in cleartext to a remote host.
    """
    if not isinstance(base_url, str):
        raise ValueError("OnceRail: base_url must be a string URL (https://...).")
    try:
        parts = urllib.parse.urlsplit(base_url)
        host = (parts.hostname or "").lower()
    except ValueError:
        raise ValueError("OnceRail: base_url must be an absolute URL (https://...), got %r." % (base_url,))
    scheme = parts.scheme.lower()
    if scheme == "https" and host:
        return base_url
    if scheme == "http" and host in _LOOPBACK_HOSTS:
        return base_url
    raise ValueError(
        "OnceRail: insecure base_url %r. Use https:// so the API key is not sent in cleartext "
        "(http:// is allowed only for localhost, 127.0.0.1 or [::1])." % (base_url,)
    )


def _origin(url: str):
    parts = urllib.parse.urlsplit(url)
    scheme = parts.scheme.lower()
    port = parts.port
    if port is None:
        port = {"https": 443, "http": 80}.get(scheme)
    return (scheme, (parts.hostname or "").lower(), port)


def _strip_sensitive_headers(req: "urllib.request.Request") -> None:
    for store in (req.headers, req.unredirected_hdrs):
        for name in [n for n in store if n.lower() in _SENSITIVE_HEADERS]:
            del store[name]


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Drop credentials when a redirect leaves the original origin.

    urllib forwards the Authorization header to the redirect target, even across
    hosts or from https to http. If a redirect changes scheme, host or port, the
    Authorization and X-OnceRail-Key headers are removed before the redirected
    request is sent. Redirects that downgrade https to http are refused outright.
    """

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new_req = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new_req is None:
            return None
        old_origin = _origin(req.full_url)
        new_origin = _origin(new_req.full_url)
        if old_origin[0] == "https" and new_origin[0] != "https" and new_origin[1] not in _LOOPBACK_HOSTS:
            raise urllib.error.HTTPError(
                new_req.full_url, code, "OnceRail: refusing redirect from https to insecure %s" % new_origin[0], headers, fp
            )
        if new_origin != old_origin:
            _strip_sensitive_headers(new_req)
        return new_req


_opener = urllib.request.build_opener(_SafeRedirectHandler())


class OnceRailError(Exception):
    """Raised for non-2xx API responses."""

    def __init__(self, message: str, status: int, body: Any = None, request_id: Optional[str] = None):
        super().__init__(message)
        self.status = status
        self.body = body
        self.request_id = request_id
        self.code = body.get("error") if isinstance(body, dict) else None


class OnceRailUnavailableError(OnceRailError):
    """The ledger could not be reached or answered with HTTP 5xx.

    reason is "timeout", "connection_error" or "http_5xx". status is the HTTP status for 5xx, or 0 otherwise.
    """

    def __init__(self, message: str, reason: str, status: int = 0, body: Any = None, request_id: Optional[str] = None):
        super().__init__(message, status, body, request_id)
        self.reason = reason


def _validate_choice(value: Any, allowed: tuple, name: str) -> Any:
    if value is not None and value not in allowed:
        raise ValueError("OnceRail: %s must be one of %s, got %r." % (name, " or ".join(repr(a) for a in allowed), value))
    return value


def _is_timeout(exc: BaseException) -> bool:
    if isinstance(exc, (socket.timeout, TimeoutError)):
        return True
    reason = getattr(exc, "reason", None)
    return isinstance(reason, (socket.timeout, TimeoutError)) or "timed out" in str(reason or "")


def _with_receipt_alias(parsed: Any) -> Any:
    """Add receiptUrl next to receipt_url when the API returns a shareable receipt URL."""
    if isinstance(parsed, dict):
        if isinstance(parsed.get("receipt_url"), str) and "receiptUrl" not in parsed:
            parsed["receiptUrl"] = parsed["receipt_url"]
        actions = parsed.get("actions")
        if isinstance(actions, list):
            for a in actions:
                _with_receipt_alias(a)
    return parsed


def _is_shadow_result(check: Dict[str, Any], mode: Optional[str]) -> bool:
    """Shadow result: explicit shadow_allowed, or shadow: true on a response that is not a duplicate."""
    if check.get("status") == "shadow_allowed" or check.get("decision") == "shadow_allowed":
        return True
    if check.get("status") == "duplicate":
        return False
    return check.get("shadow") is True and mode == "shadow"


def _strip_none(d: Dict[str, Any]) -> Dict[str, Any]:
    return {k: v for k, v in d.items() if v is not None}


class OnceRail:
    """Client for the OnceRail action ledger.

    :param api_key: workspace agent key. Falls back to ONCERAIL_API_KEY.
    :param base_url: defaults to https://oncerail.com.
    :param workspace_id: sent as X-OnceRail-Workspace; must match the key's workspace.
    :param timeout: per-request timeout in seconds (legacy name; timeout_seconds wins when both are given).
    :param timeout_seconds: per-request timeout budget in seconds. Default 5.0.
    :param on_unavailable: "fail_closed" (default) raises on network timeout, connection error or HTTP 5xx,
        safe for Stripe refunds and payments. "fail_open" makes check() log a warning and return
        {"status": "bypassed_fail_open", "bypassed": True, "reason": ...} on network timeout, connection
        error or HTTP 5xx only. 401, 403, 409 and other 4xx always raise.
    :param mode: default policy mode for check and run_once, "enforce" or "shadow". Sent as "mode" when set.
    :param transport: optional callable(method, url, headers, body_bytes) -> (status, headers, body_bytes),
        used by tests to mock HTTP.
    """

    def __init__(
        self,
        api_key: Optional[str] = None,
        base_url: str = DEFAULT_BASE_URL,
        workspace_id: Optional[str] = None,
        timeout: Optional[float] = None,
        transport: Optional[Callable[..., Any]] = None,
        timeout_seconds: Optional[float] = None,
        on_unavailable: str = "fail_closed",
        mode: Optional[str] = None,
    ):
        api_key = api_key or os.environ.get("ONCERAIL_API_KEY")
        if not api_key:
            raise ValueError("OnceRail: api_key is required (pass api_key or set ONCERAIL_API_KEY).")
        self.api_key = api_key
        self.base_url = _validate_base_url(base_url).rstrip("/")
        self.workspace_id = workspace_id
        resolved = timeout_seconds if timeout_seconds is not None else timeout
        if resolved is None:
            resolved = DEFAULT_TIMEOUT_SECONDS
        if not isinstance(resolved, (int, float)) or isinstance(resolved, bool) or resolved <= 0:
            raise ValueError("OnceRail: timeout_seconds must be a positive number of seconds, got %r." % (resolved,))
        self.timeout = float(resolved)
        self.timeout_seconds = self.timeout
        self.on_unavailable = _validate_choice(on_unavailable, ("fail_closed", "fail_open"), "on_unavailable")
        self.mode = _validate_choice(mode, ("enforce", "shadow"), "mode")
        self._transport = transport

    # ---------- HTTP ----------

    def _request(self, method: str, path: str, body: Any = None, key: Optional[str] = None) -> Any:
        headers = {
            "Accept": "application/json",
            "Authorization": "Bearer " + (key or self.api_key),
            "User-Agent": "oncerail-sdk-python/" + VERSION,
        }
        if self.workspace_id:
            headers["X-OnceRail-Workspace"] = self.workspace_id
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        url = self.base_url + path
        try:
            if self._transport is not None:
                status, resp_headers, raw = self._transport(method, url, headers, data)
            else:
                req = urllib.request.Request(url, data=data, method=method, headers=headers)
                try:
                    with _opener.open(req, timeout=self.timeout) as resp:
                        status, resp_headers, raw = resp.status, resp.headers, resp.read()
                except urllib.error.HTTPError as e:
                    status, resp_headers, raw = e.code, e.headers, e.read()
        except urllib.error.HTTPError:
            raise
        except (urllib.error.URLError, OSError, socket.timeout) as e:
            if _is_timeout(e):
                raise OnceRailUnavailableError("OnceRail request timed out after %s s" % self.timeout, "timeout") from e
            raise OnceRailUnavailableError("OnceRail connection error: %s" % (getattr(e, "reason", None) or e), "connection_error") from e
        if isinstance(raw, str):
            raw = raw.encode("utf-8")
        parsed: Any = None
        if raw:
            try:
                parsed = json.loads(raw.decode("utf-8"))
            except ValueError:
                parsed = raw.decode("utf-8", errors="replace")
        if status < 200 or status >= 300:
            message = parsed.get("message") if isinstance(parsed, dict) else None
            request_id = None
            if resp_headers is not None:
                try:
                    request_id = resp_headers.get("x-request-id")
                except Exception:
                    request_id = None
            message = message or ("OnceRail request failed with HTTP %s" % status)
            if status >= 500:
                raise OnceRailUnavailableError(message, "http_5xx", status, parsed, request_id)
            raise OnceRailError(message, status, parsed, request_id)
        return _with_receipt_alias(parsed)

    # ---------- API ----------

    def check(
        self,
        idempotency_key: str,
        agent_id: str,
        action_type: str,
        target_ref: str,
        summary: str,
        metadata: Optional[Dict[str, Any]] = None,
        payload_hash: Optional[str] = None,
        payload: Any = None,
        workspace_id: Optional[str] = None,
        mode: Optional[str] = None,
    ) -> Dict[str, Any]:
        """POST /v1/actions/check. Returns status proceed | duplicate | awaiting_approval | denied
        (or shadow_allowed in shadow mode).

        mode: optional "enforce" or "shadow" for this call; overrides the client mode and is sent in the JSON body.
        With on_unavailable="fail_open", a network timeout, connection error or HTTP 5xx returns
        {"status": "bypassed_fail_open", "bypassed": True, "reason": ...} instead of raising.
        """
        body = _strip_none({
            "idempotency_key": idempotency_key,
            "agent_id": agent_id,
            "action_type": action_type,
            "target_ref": target_ref,
            "summary": summary,
            "metadata": metadata,
            "payload_hash": payload_hash,
            "payload": payload,
            "workspace_id": workspace_id,
            "mode": _validate_choice(mode, ("enforce", "shadow"), "mode") or self.mode,
        })
        try:
            return self._request("POST", "/v1/actions/check", body)
        except OnceRailUnavailableError as e:
            if self.on_unavailable != "fail_open":
                raise
            reason = ("http_%s: %s" % (e.status, e)) if e.reason == "http_5xx" else ("%s: %s" % (e.reason, e))
            bypass = {"status": "bypassed_fail_open", "bypassed": True, "reason": reason}
            if e.reason == "http_5xx":
                bypass["http_status"] = e.status
            _logger.warning(
                'OnceRail: ledger unavailable (%s); on_unavailable is "fail_open", so the check was bypassed '
                "and the action is not recorded.", reason,
            )
            return bypass

    def commit(
        self,
        action_id: str,
        commit_token: str,
        payload_hash: str,
        outcome: str,
        provider_receipt_id: str,
        rollback_url: Optional[str] = None,
        rollback_payload: Any = None,
    ) -> Dict[str, Any]:
        """POST /v1/actions/{id}/commit. outcome is "succeeded" or "failed"."""
        if outcome not in ("succeeded", "failed"):
            raise ValueError('outcome must be "succeeded" or "failed"')
        body = _strip_none({
            "commit_token": commit_token,
            "payload_hash": payload_hash,
            "outcome": outcome,
            "provider_receipt_id": provider_receipt_id,
            "rollback_url": rollback_url,
            "rollback_payload": rollback_payload,
        })
        return self._request("POST", "/v1/actions/%s/commit" % urllib.parse.quote(action_id, safe=""), body)

    def rollback(
        self,
        action_id: str,
        rollback_token: str,
        reversal_proof: Optional[str] = None,
        actor: Optional[str] = None,
        provider_receipt_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """POST /v1/actions/{id}/rollback. Requires the rollback_token returned by commit."""
        body = _strip_none({
            "rollback_token": rollback_token,
            "reversal_proof": reversal_proof,
            "actor": actor,
            "provider_receipt_id": provider_receipt_id,
        })
        return self._request("POST", "/v1/actions/%s/rollback" % urllib.parse.quote(action_id, safe=""), body)

    def get_action(self, action_id: str) -> Dict[str, Any]:
        """GET /v1/actions/{id}. Includes audit_events and hash_chain_valid."""
        return self._request("GET", "/v1/actions/%s" % urllib.parse.quote(action_id, safe=""))

    def list_actions(self, limit: Optional[int] = None, workspace_id: Optional[str] = None) -> Dict[str, Any]:
        """GET /v1/actions."""
        q = {}
        if limit is not None:
            q["limit"] = str(limit)
        if workspace_id is not None:
            q["workspace_id"] = workspace_id
        qs = ("?" + urllib.parse.urlencode(q)) if q else ""
        return self._request("GET", "/v1/actions" + qs)

    def claim(
        self,
        action_id: str,
        claim_ttl_seconds: Optional[int] = None,
        payload_hash: Optional[str] = None,
    ) -> Dict[str, Any]:
        """POST /v1/actions/{id}/claim.

        Claim requires the canonical payload_hash from check. After proceed, or after a human
        approves a gated action, claim the single-use commit_token once with the agent key.
        Returns {action_id, status: "proceed", commit_token, payload_hash, expires_at, claim_expires_at}.
        HTTP 409 if the action is not claimable, the token was already claimed, or payload_hash differs.

        claim_ttl_seconds is optional. When set, it is sent as claim_ttl_seconds (integer 1..86400).
        If claim succeeds and commit never arrives, the action moves to needs_reconciliation
        after claim_expires_at. The default claim TTL is 300 seconds.
        """
        if not payload_hash:
            stored = self.get_action(action_id)
            payload_hash = stored.get("payload_hash") if isinstance(stored, dict) else None
        if not payload_hash:
            raise ValueError("OnceRail: the stored action did not include a payload_hash.")
        body = {"payload_hash": payload_hash}
        if claim_ttl_seconds is not None:
            body["claim_ttl_seconds"] = claim_ttl_seconds
        return self._request("POST", "/v1/actions/%s/claim" % urllib.parse.quote(action_id, safe=""), body)

    def decide(self, action_id: str, decision: str, actor: str, payload_hash: str, approver_key: str) -> Dict[str, Any]:
        """POST /v1/actions/{id}/decision. Requires the workspace APPROVER key; agent keys get 403."""
        if decision not in ("approved", "rejected"):
            raise ValueError('decision must be "approved" or "rejected"')
        if not approver_key:
            raise ValueError("approver_key is required")
        body = {"decision": decision, "actor": actor, "payload_hash": payload_hash}
        return self._request("POST", "/v1/actions/%s/decision" % urllib.parse.quote(action_id, safe=""), body, key=approver_key)

    def list_reconciliation(self, approver_key: Optional[str] = None) -> Dict[str, Any]:
        """GET /v1/reconciliation. Requires the workspace APPROVER key; agent keys get 403.

        Returns {"actions": [...]} for actions in needs_reconciliation.
        """
        if not approver_key:
            raise ValueError("approver_key is required")
        return self._request("GET", "/v1/reconciliation", key=approver_key)

    def reconcile(
        self,
        action_id: str,
        resolution: str,
        approver_key: Optional[str] = None,
        owner: Optional[str] = None,
        provider_evidence: Optional[str] = None,
        provider_receipt_id: Optional[str] = None,
        notes: Optional[str] = None,
    ) -> Dict[str, Any]:
        """POST /v1/actions/{id}/reconcile. Requires the workspace APPROVER key; agent keys get 403.

        resolution must be reconciled_succeeded, reconciled_failed, or reconciled_rolled_back.
        Optional body fields: owner, provider_evidence, provider_receipt_id, notes.
        """
        if not approver_key:
            raise ValueError("approver_key is required")
        if resolution not in ("reconciled_succeeded", "reconciled_failed", "reconciled_rolled_back"):
            raise ValueError(
                "resolution must be reconciled_succeeded, reconciled_failed, or reconciled_rolled_back"
            )
        body = _strip_none({
            "owner": owner,
            "provider_evidence": provider_evidence,
            "resolution": resolution,
            "provider_receipt_id": provider_receipt_id,
            "notes": notes,
        })
        return self._request(
            "POST",
            "/v1/actions/%s/reconcile" % urllib.parse.quote(action_id, safe=""),
            body,
            key=approver_key,
        )

    def status(self) -> Dict[str, Any]:
        """GET /v1/status."""
        return self._request("GET", "/v1/status")

    def approval_url(self, action_id: str) -> str:
        return "%s/approvals/%s" % (self.base_url, urllib.parse.quote(action_id, safe=""))

    def wait_for_approval(self, action_id: str, timeout: float = 30.0, poll_interval: float = 2.0) -> Dict[str, Any]:
        """Poll GET /v1/actions/{id} until it leaves awaiting_approval or timeout passes.

        After approval the live API reports status "approved"; after rejection, "rejected".
        GET never returns commit_token. Claim it afterwards with claim().
        """
        deadline = time.monotonic() + timeout
        while True:
            action = self.get_action(action_id)
            if action.get("status") != "awaiting_approval":
                return action
            if time.monotonic() + poll_interval > deadline:
                return action
            time.sleep(poll_interval)

    # ---------- run_once ----------

    def run_once(
        self,
        fn: Callable[[Dict[str, Any]], Any],
        *,
        idempotency_key: str,
        agent_id: str,
        action_type: str,
        target_ref: str,
        summary: str,
        metadata: Optional[Dict[str, Any]] = None,
        payload: Any = None,
        payload_hash: Optional[str] = None,
        wait_for_approval: float = 0,
        poll_interval: float = 2.0,
        commit_token: Optional[str] = None,
        commit_failure_on_error: Any = False,
        receipt_id: Optional[Callable[[Any], Optional[str]]] = None,
        mode: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Run a side effect at most once.

        fn receives a context dict with action_id, commit_token and payload_hash.
        fn may return a receipt id string, a dict with "provider_receipt_id", or an object/dict with "id".

        Returns a dict with "status":
          executed | duplicate | awaiting_approval | denied | rejected | approval_timeout
          | approved_commit_token_required
        and "executed": bool. fn only runs for "executed".

        mode: optional "enforce" or "shadow" for the check. In shadow mode the side effect runs even when
        policy would have paused or denied it, and the result carries "shadow": True.
        With on_unavailable="fail_open", if the ledger is unreachable (timeout, connection error, 5xx) fn runs
        without a lock or commit and the result carries "bypassed": True.
        """
        check = self.check(
            idempotency_key=idempotency_key,
            agent_id=agent_id,
            action_type=action_type,
            target_ref=target_ref,
            summary=summary,
            metadata=metadata,
            payload=payload,
            payload_hash=payload_hash,
            mode=mode,
        )
        st = check.get("status")
        effective_mode = mode or self.mode

        if st == "bypassed_fail_open":
            result = fn({"action_id": None, "commit_token": None, "payload_hash": None, "check": check})
            receipt = _extract_receipt(result, receipt_id)
            return {
                "status": "executed", "executed": True, "bypassed": True,
                "action_id": None, "payload_hash": None, "result": result,
                "provider_receipt_id": receipt["provider_receipt_id"] if receipt else None,
                "commit": None, "rollback_token": None, "check": check, "reason": check.get("reason"),
            }

        if isinstance(check, dict) and _is_shadow_result(check, effective_mode):
            return self._execute_shadow(check, fn, commit_failure_on_error, receipt_id)
        opts = dict(commit_failure_on_error=commit_failure_on_error, receipt_id=receipt_id)

        if st == "proceed":
            return self._claim_and_execute(
                check["action_id"],
                check["payload_hash"],
                check,
                fn,
                commit_token,
                opts,
                {
                    "executed": False,
                    "action_id": check["action_id"],
                    "payload_hash": check.get("payload_hash"),
                    "check": check,
                },
            )

        if st == "denied":
            return {
                "status": "denied", "executed": False, "action_id": check.get("action_id"),
                "payload_hash": check.get("payload_hash"), "check": check, "reason": check.get("policy_reason"),
            }

        if st == "duplicate":
            resumed = self._try_resume_approved(check, fn, commit_token, opts)
            if resumed is not None:
                return resumed
            return {
                "status": "rejected" if check.get("action_status") == "rejected" else "duplicate",
                "executed": False,
                "action_id": check.get("action_id"),
                "payload_hash": check.get("payload_hash"),
                "check": check,
                "provider_receipt_id": check.get("provider_receipt_id"),
                "reason": check.get("message"),
            }

        if st != "awaiting_approval":
            raise OnceRailError("Unexpected check status: %r" % st, 200, check)

        base = {
            "executed": False,
            "action_id": check["action_id"],
            "payload_hash": check.get("payload_hash"),
            "check": check,
            "approval_id": check.get("approval_id"),
            "approval_url": self.approval_url(check["action_id"]),
            "expires_at": check.get("expires_at"),
            "reason": check.get("policy_reason"),
        }
        if not wait_for_approval or wait_for_approval <= 0:
            return dict(base, status="awaiting_approval")
        action = self.wait_for_approval(check["action_id"], timeout=wait_for_approval, poll_interval=poll_interval)
        a_status = action.get("status")
        if a_status == "awaiting_approval":
            return dict(base, status="approval_timeout", action=action)
        if a_status == "rejected":
            return dict(base, status="rejected", action=action)
        if _is_approved_for_claim(action):
            return self._claim_and_execute(
                check["action_id"],
                action.get("payload_hash") or check["payload_hash"],
                check,
                fn,
                commit_token,
                opts,
                dict(base, action=action),
            )
        return dict(base, status="duplicate", action=action, provider_receipt_id=action.get("provider_receipt_id"))

    def _try_resume_approved(self, check, fn, commit_token, opts):
        if check.get("action_status") not in ("locked", "approved"):
            return None
        action = self.get_action(check["action_id"])
        # Live status after approval is "approved". Older approvals reported "locked"
        # with policy_decision "awaiting_approval". A plain in-flight lock is not claimed.
        if not _is_approved_for_claim(action):
            return None
        skipped = {
            "executed": False,
            "action_id": check.get("action_id"),
            "payload_hash": check.get("payload_hash"),
            "check": check,
            "action": action,
            "provider_receipt_id": check.get("provider_receipt_id"),
            "reason": check.get("message"),
        }
        return self._claim_and_execute(
            check["action_id"],
            action.get("payload_hash") or check.get("payload_hash"),
            check,
            fn,
            commit_token,
            opts,
            skipped,
        )

    def _claim_and_execute(self, action_id, payload_hash, check, fn, commit_token, opts, skipped):
        """Use a supplied commit token, otherwise claim one. A 409 claim does not run fn."""
        if commit_token:
            return self._execute(action_id, commit_token, payload_hash, check, fn, **opts)
        try:
            claimed = self.claim(action_id, payload_hash=payload_hash)
        except OnceRailError as error:
            if error.status == 409:
                return dict(skipped, status="duplicate", reason=str(error))
            raise
        token = claimed.get("commit_token") if isinstance(claimed, dict) else None
        if not token:
            return dict(skipped, status="approved_commit_token_required", reason="claim did not return a commit_token")
        return self._execute(
            action_id,
            token,
            claimed.get("payload_hash") or payload_hash,
            claimed,
            fn,
            **opts
        )

    def _execute_shadow(self, check, fn, commit_failure_on_error=False, receipt_id=None):
        """Shadow mode never blocks. With a commit_token the action is committed as usual; without one fn runs uncommitted."""
        token = check.get("commit_token")
        if not (isinstance(token, str) and token) and check.get("action_id") and check.get("payload_hash"):
            try:
                claimed = self.claim(check["action_id"], payload_hash=check.get("payload_hash"))
            except OnceRailError:
                claimed = None
            token = claimed.get("commit_token") if isinstance(claimed, dict) else None
            if isinstance(token, str) and token:
                check = dict(check, commit_token=token, payload_hash=claimed.get("payload_hash") or check.get("payload_hash"))
        if isinstance(token, str) and token:
            out = self._execute(check["action_id"], token, check.get("payload_hash"), check, fn,
                                commit_failure_on_error=commit_failure_on_error, receipt_id=receipt_id)
            return dict(out, shadow=True, check=check)
        ctx = {"action_id": check.get("action_id"), "commit_token": None, "payload_hash": check.get("payload_hash"), "check": check}
        result = fn(ctx)
        receipt = _extract_receipt(result, receipt_id)
        out = {
            "status": "executed", "executed": True, "shadow": True,
            "action_id": check.get("action_id"), "payload_hash": check.get("payload_hash"),
            "result": result, "provider_receipt_id": receipt["provider_receipt_id"] if receipt else None,
            "commit": None, "rollback_token": None, "check": check,
        }
        if check.get("receipt_url"):
            out["receipt_url"] = check["receipt_url"]
            out["receiptUrl"] = check["receipt_url"]
        return out

    def _execute(self, action_id, commit_token, payload_hash, check, fn, commit_failure_on_error=False, receipt_id=None):
        ctx = {"action_id": action_id, "commit_token": commit_token, "payload_hash": payload_hash, "check": check}
        try:
            result = fn(ctx)
        except Exception as error:
            if commit_failure_on_error:
                rid = commit_failure_on_error(error) if callable(commit_failure_on_error) else "error:" + type(error).__name__
                try:
                    self.commit(action_id, commit_token, payload_hash, "failed", rid)
                except Exception:
                    pass
            raise
        receipt = _extract_receipt(result, receipt_id)
        if receipt is None:
            raise ValueError(
                "run_once: fn must return a provider receipt id (a string, {'provider_receipt_id': ...}, "
                "or an object with 'id'), or pass receipt_id=. Action %s stays locked and was not committed." % action_id
            )
        commit = self.commit(
            action_id,
            commit_token,
            payload_hash,
            "succeeded",
            receipt["provider_receipt_id"],
            rollback_url=receipt.get("rollback_url"),
            rollback_payload=receipt.get("rollback_payload"),
        )
        out = {
            "status": "executed",
            "executed": True,
            "action_id": action_id,
            "payload_hash": payload_hash,
            "result": result,
            "provider_receipt_id": receipt["provider_receipt_id"],
            "commit": commit,
            "rollback_token": commit.get("rollback_token") if isinstance(commit, dict) else None,
        }
        link = None
        if isinstance(commit, dict) and commit.get("receipt_url"):
            link = commit["receipt_url"]
        elif isinstance(check, dict) and check.get("receipt_url"):
            link = check["receipt_url"]
        if link:
            out["receipt_url"] = link
            out["receiptUrl"] = link
        return out


def _is_approved_for_claim(action: Dict[str, Any]) -> bool:
    """Approved gated actions are claimable. Live status is approved; older approvals reported locked."""
    if action.get("status") == "approved":
        return True
    return action.get("status") == "locked" and action.get("policy_decision") == "awaiting_approval"


def _extract_receipt(result: Any, custom: Optional[Callable[[Any], Optional[str]]]) -> Optional[Dict[str, Any]]:
    if custom is not None:
        rid = custom(result)
        return {"provider_receipt_id": rid} if rid else None
    if isinstance(result, str) and result:
        return {"provider_receipt_id": result}
    if isinstance(result, dict):
        rid = result.get("provider_receipt_id") or result.get("id")
        if not isinstance(rid, str) or not rid:
            return None
        return {
            "provider_receipt_id": rid,
            "rollback_url": result.get("rollback_url"),
            "rollback_payload": result.get("rollback_payload"),
        }
    rid = getattr(result, "id", None)
    if isinstance(rid, str) and rid:
        return {"provider_receipt_id": rid}
    return None


OnceRailClient = OnceRail


class AsyncOnceRailClient:
    """Async client for the OnceRail action ledger.

    Same methods as OnceRailClient. HTTP runs in a worker thread so the event loop is not blocked.
    """

    def __init__(
        self,
        api_key: Optional[str] = None,
        base_url: str = DEFAULT_BASE_URL,
        workspace_id: Optional[str] = None,
        timeout: Optional[float] = None,
        transport: Optional[Callable[..., Any]] = None,
        timeout_seconds: Optional[float] = None,
        on_unavailable: str = "fail_closed",
        mode: Optional[str] = None,
    ):
        self._sync = OnceRail(
            api_key=api_key,
            base_url=base_url,
            workspace_id=workspace_id,
            timeout=timeout,
            transport=transport,
            timeout_seconds=timeout_seconds,
            on_unavailable=on_unavailable,
            mode=mode,
        )
        self.api_key = self._sync.api_key
        self.base_url = self._sync.base_url
        self.workspace_id = self._sync.workspace_id

    async def _call(self, fn, *args, **kwargs):
        import asyncio
        loop = asyncio.get_running_loop()
        return await loop.run_in_executor(None, lambda: fn(*args, **kwargs))

    async def check(self, *args, **kwargs):
        return await self._call(self._sync.check, *args, **kwargs)

    async def claim(
        self,
        action_id: str,
        claim_ttl_seconds: Optional[int] = None,
        payload_hash: Optional[str] = None,
    ) -> Dict[str, Any]:
        """POST /v1/actions/{id}/claim. Same contract as OnceRailClient.claim."""
        return await self._call(self._sync.claim, action_id, claim_ttl_seconds, payload_hash)

    async def list_reconciliation(self, approver_key: Optional[str] = None) -> Dict[str, Any]:
        """GET /v1/reconciliation. Same contract as OnceRailClient.list_reconciliation."""
        return await self._call(self._sync.list_reconciliation, approver_key)

    async def reconcile(self, *args, **kwargs):
        """POST /v1/actions/{id}/reconcile. Same contract as OnceRailClient.reconcile."""
        return await self._call(self._sync.reconcile, *args, **kwargs)

    async def commit(self, *args, **kwargs):
        return await self._call(self._sync.commit, *args, **kwargs)

    async def rollback(self, *args, **kwargs):
        return await self._call(self._sync.rollback, *args, **kwargs)

    async def get_action(self, action_id: str) -> Dict[str, Any]:
        return await self._call(self._sync.get_action, action_id)

    async def list_actions(self, *args, **kwargs):
        return await self._call(self._sync.list_actions, *args, **kwargs)

    async def decide(self, *args, **kwargs):
        return await self._call(self._sync.decide, *args, **kwargs)

    async def status(self) -> Dict[str, Any]:
        return await self._call(self._sync.status)

    def approval_url(self, action_id: str) -> str:
        return self._sync.approval_url(action_id)

    async def wait_for_approval(self, *args, **kwargs):
        return await self._call(self._sync.wait_for_approval, *args, **kwargs)

    async def run_once(self, fn, **kwargs):
        """Async run_once. fn may be a sync callback or an async callback."""
        import asyncio
        import inspect

        def wrapped(ctx):
            result = fn(ctx)
            if inspect.isawaitable(result):
                return asyncio.run(result)
            return result

        return await self._call(lambda: self._sync.run_once(wrapped, **kwargs))
