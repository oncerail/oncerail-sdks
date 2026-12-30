import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from oncerail import AsyncOnceRailClient, OnceRail, OnceRailClient, OnceRailError  # noqa: E402


class FakeTransport:
    def __init__(self, handler):
        self.handler = handler
        self.calls = []

    def __call__(self, method, url, headers, body):
        parsed = json.loads(body.decode("utf-8")) if body else None
        call = {"method": method, "url": url, "headers": headers, "body": parsed}
        self.calls.append(call)
        status, payload = self.handler(call, self.calls)
        return status, {"x-request-id": "req_test"}, json.dumps(payload).encode("utf-8")


ACTION = dict(
    idempotency_key="refund_ch_123",
    agent_id="billing-agent",
    action_type="stripe.refund",
    target_ref="ch_123",
    summary="Refund $25.00",
    metadata={"amount": 25, "recipient_count": 1, "currency": "USD"},
)


class ClientTests(unittest.TestCase):
    def test_check_sends_snake_case_body_and_headers(self):
        t = FakeTransport(lambda c, calls: (200, {"status": "proceed", "action_id": "act_1", "commit_token": "oct_1", "payload_hash": "h1"}))
        rail = OnceRail("or_agent_test", base_url="https://oncerail.com/", workspace_id="ws_1", transport=t)
        res = rail.check(**ACTION)
        self.assertEqual(res["status"], "proceed")
        self.assertEqual(t.calls[0]["url"], "https://oncerail.com/v1/actions/check")
        self.assertEqual(t.calls[0]["method"], "POST")
        self.assertEqual(t.calls[0]["headers"]["Authorization"], "Bearer or_agent_test")
        self.assertEqual(t.calls[0]["headers"]["X-OnceRail-Workspace"], "ws_1")
        self.assertEqual(t.calls[0]["body"], ACTION)

    def test_commit_rollback_get_list_paths(self):
        def handler(c, calls):
            if c["method"] == "GET" and "/v1/actions?" in c["url"]:
                return 200, {"workspace_id": "ws_1", "actions": []}
            return 200, {"action_id": "act_1", "status": "committed", "rollback_token": "ort_1"}
        t = FakeTransport(handler)
        rail = OnceRail("k", transport=t)
        rail.commit("act_1", "oct_1", "h1", "succeeded", "re_1", rollback_url="https://example.com/rb")
        rail.rollback("act_1", "ort_1", reversal_proof="rb_1", actor="billing-agent")
        rail.get_action("act_1")
        rail.list_actions(limit=5)
        self.assertEqual([(c["method"], c["url"]) for c in t.calls], [
            ("POST", "https://oncerail.com/v1/actions/act_1/commit"),
            ("POST", "https://oncerail.com/v1/actions/act_1/rollback"),
            ("GET", "https://oncerail.com/v1/actions/act_1"),
            ("GET", "https://oncerail.com/v1/actions?limit=5"),
        ])
        self.assertEqual(t.calls[0]["body"], {
            "commit_token": "oct_1", "payload_hash": "h1", "outcome": "succeeded",
            "provider_receipt_id": "re_1", "rollback_url": "https://example.com/rb",
        })
        self.assertEqual(t.calls[1]["body"], {"rollback_token": "ort_1", "reversal_proof": "rb_1", "actor": "billing-agent"})

    def test_decide_uses_approver_key(self):
        t = FakeTransport(lambda c, calls: (200, {"status": "approved", "action_id": "act_2", "commit_token": "oct_2", "payload_hash": "h2"}))
        rail = OnceRail("agent_key", transport=t)
        d = rail.decide("act_2", "approved", "ops", "h2", "approver_key")
        self.assertEqual(d["commit_token"], "oct_2")
        self.assertEqual(t.calls[0]["headers"]["Authorization"], "Bearer approver_key")
        self.assertEqual(t.calls[0]["body"], {"decision": "approved", "actor": "ops", "payload_hash": "h2"})

    def test_http_error_raises(self):
        t = FakeTransport(lambda c, calls: (409, {"error": "payload_hash_mismatch", "message": "payload_hash does not match the locked action."}))
        rail = OnceRail("k", transport=t)
        with self.assertRaises(OnceRailError) as cm:
            rail.commit("act_1", "oct", "bad", "succeeded", "re")
        self.assertEqual(cm.exception.status, 409)
        self.assertEqual(cm.exception.code, "payload_hash_mismatch")
        self.assertEqual(cm.exception.request_id, "req_test")

    def test_requires_api_key(self):
        old = os.environ.pop("ONCERAIL_API_KEY", None)
        try:
            with self.assertRaises(ValueError):
                OnceRail(transport=lambda *a: (200, {}, b"{}"))
        finally:
            if old is not None:
                os.environ["ONCERAIL_API_KEY"] = old


class RunOnceTests(unittest.TestCase):
    def test_proceed_executes_and_commits(self):
        def handler(c, calls):
            if c["url"].endswith("/check"):
                return 200, {"status": "proceed", "action_id": "act_1", "payload_hash": "h1"}
            if c["url"].endswith("/claim"):
                return 200, {"status": "proceed", "action_id": "act_1", "commit_token": "oct_1", "payload_hash": "h1"}
            return 200, {"action_id": "act_1", "status": "committed", "rollback_token": "ort_1"}
        t = FakeTransport(handler)
        rail = OnceRail("k", transport=t)
        runs = []

        def fn(ctx):
            runs.append(ctx)
            return {"id": "re_1"}

        out = rail.run_once(fn, **ACTION)
        self.assertEqual(len(runs), 1)
        self.assertEqual(runs[0]["commit_token"], "oct_1")
        self.assertEqual(out["status"], "executed")
        self.assertTrue(out["executed"])
        self.assertEqual(out["provider_receipt_id"], "re_1")
        self.assertEqual(out["rollback_token"], "ort_1")
        self.assertEqual(t.calls[1]["url"].endswith("/claim"), True)
        self.assertEqual(t.calls[1]["body"], {"payload_hash": "h1"})
        self.assertEqual(t.calls[2]["body"], {"commit_token": "oct_1", "payload_hash": "h1", "outcome": "succeeded", "provider_receipt_id": "re_1"})

    def test_duplicate_does_not_execute(self):
        t = FakeTransport(lambda c, calls: (200, {"status": "duplicate", "action_id": "act_1", "provider_receipt_id": "re_1", "original_timestamp": "t", "action_status": "committed", "payload_hash": "h1"}))
        rail = OnceRail("k", transport=t)
        runs = []
        out = rail.run_once(lambda ctx: runs.append(1) or "re_x", **ACTION)
        self.assertEqual(runs, [])
        self.assertEqual(out["status"], "duplicate")
        self.assertFalse(out["executed"])
        self.assertEqual(out["provider_receipt_id"], "re_1")
        self.assertEqual(len(t.calls), 1)

    def test_awaiting_approval_does_not_execute(self):
        t = FakeTransport(lambda c, calls: (200, {"status": "awaiting_approval", "action_id": "act_9", "approval_id": "apr_9", "payload_hash": "h9", "expires_at": "x", "policy_reason": "amount 250"}))
        rail = OnceRail("k", transport=t)
        runs = []
        out = rail.run_once(lambda ctx: runs.append(1) or "re", **ACTION)
        self.assertEqual(runs, [])
        self.assertEqual(out["status"], "awaiting_approval")
        self.assertEqual(out["approval_url"], "https://oncerail.com/approvals/act_9")
        self.assertEqual(out["approval_id"], "apr_9")

    def test_denied_does_not_execute(self):
        t = FakeTransport(lambda c, calls: (200, {"status": "denied", "action_id": "act_d", "payload_hash": "hd", "policy_reason": "denied by workspace policy"}))
        rail = OnceRail("k", transport=t)
        runs = []
        out = rail.run_once(lambda ctx: runs.append(1) or "x", **ACTION)
        self.assertEqual(runs, [])
        self.assertEqual(out["status"], "denied")

    def test_wait_then_approved_claims_and_commits(self):
        state = {"polls": 0}

        def handler(c, calls):
            if c["url"].endswith("/check"):
                return 200, {"status": "awaiting_approval", "action_id": "act_9", "approval_id": "apr_9", "payload_hash": "h9", "expires_at": "x"}
            if c["method"] == "GET":
                state["polls"] += 1
                st = "awaiting_approval" if state["polls"] < 2 else "approved"
                return 200, {"action_id": "act_9", "status": st, "policy_decision": "awaiting_approval", "payload_hash": "h9"}
            if c["url"].endswith("/claim"):
                return 200, {"action_id": "act_9", "status": "proceed", "commit_token": "oct_claimed", "payload_hash": "h9", "expires_at": None}
            return 200, {"action_id": "act_9", "status": "committed", "rollback_token": "ort_9"}

        t = FakeTransport(handler)
        rail = OnceRail("k", transport=t)
        runs = []

        def fn(ctx):
            runs.append(ctx["commit_token"])
            return "re_9"

        done = rail.run_once(fn, wait_for_approval=5, poll_interval=0.001, **ACTION)
        self.assertEqual(done["status"], "executed")
        self.assertEqual(runs, ["oct_claimed"])
        claim_calls = [c for c in t.calls if c["url"].endswith("/claim")]
        self.assertEqual(len(claim_calls), 1)
        self.assertEqual(claim_calls[0]["method"], "POST")
        self.assertEqual(claim_calls[0]["body"], {"payload_hash": "h9"})
        commit_calls = [c for c in t.calls if c["url"].endswith("/commit")]
        self.assertEqual(commit_calls[0]["body"]["commit_token"], "oct_claimed")
        self.assertEqual(commit_calls[0]["body"]["payload_hash"], "h9")

    def test_resume_approved_duplicate(self):
        def handler(c, calls):
            if c["url"].endswith("/check"):
                return 200, {"status": "duplicate", "action_id": "act_9", "provider_receipt_id": None, "original_timestamp": "t", "action_status": "locked", "payload_hash": "h9"}
            if c["method"] == "GET":
                return 200, {"action_id": "act_9", "status": "locked", "policy_decision": "awaiting_approval", "payload_hash": "h9"}
            return 200, {"action_id": "act_9", "status": "committed"}
        t = FakeTransport(handler)
        rail = OnceRail("k", transport=t)
        runs = []
        out = rail.run_once(lambda ctx: runs.append(1) or {"provider_receipt_id": "re_9"}, commit_token="oct_from_approver", **ACTION)
        self.assertEqual(out["status"], "executed")
        self.assertEqual(len(runs), 1)

    def test_does_not_resume_plain_locked_duplicate(self):
        def handler(c, calls):
            if c["url"].endswith("/check"):
                return 200, {"status": "duplicate", "action_id": "act_1", "provider_receipt_id": None, "original_timestamp": "t", "action_status": "locked", "payload_hash": "h1"}
            if c["method"] == "GET":
                return 200, {"action_id": "act_1", "status": "locked", "policy_decision": "proceed", "payload_hash": "h1"}
            return 200, {}
        rail = OnceRail("k", transport=FakeTransport(handler))
        runs = []
        out = rail.run_once(lambda ctx: runs.append(1) or "re", commit_token="oct_1", **ACTION)
        self.assertEqual(runs, [])
        self.assertEqual(out["status"], "duplicate")

    def test_rejected_after_wait(self):
        def handler(c, calls):
            if c["url"].endswith("/check"):
                return 200, {"status": "awaiting_approval", "action_id": "act_r", "approval_id": "apr_r", "payload_hash": "hr", "expires_at": "x"}
            return 200, {"action_id": "act_r", "status": "rejected", "policy_decision": "awaiting_approval"}
        rail = OnceRail("k", transport=FakeTransport(handler))
        runs = []
        out = rail.run_once(lambda ctx: runs.append(1) or "re", wait_for_approval=1, poll_interval=0.001, **ACTION)
        self.assertEqual(runs, [])
        self.assertEqual(out["status"], "rejected")

    def test_fn_error_leaves_uncommitted(self):
        def handler(c, calls):
            if c["url"].endswith("/claim"):
                return 200, {"status": "proceed", "action_id": "act_1", "commit_token": "oct_1", "payload_hash": "h1"}
            return 200, {"status": "proceed", "action_id": "act_1", "payload_hash": "h1"}
        t = FakeTransport(handler)
        rail = OnceRail("k", transport=t)

        def fn(ctx):
            raise RuntimeError("stripe timeout")

        with self.assertRaises(RuntimeError):
            rail.run_once(fn, **ACTION)
        self.assertEqual(len(t.calls), 2)
        self.assertTrue(t.calls[1]["url"].endswith("/claim"))

    def test_fn_error_can_commit_failed(self):
        def handler(c, calls):
            if c["url"].endswith("/check"):
                return 200, {"status": "proceed", "action_id": "act_1", "payload_hash": "h1"}
            if c["url"].endswith("/claim"):
                return 200, {"status": "proceed", "action_id": "act_1", "commit_token": "oct_1", "payload_hash": "h1"}
            return 200, {"action_id": "act_1", "status": "failed"}
        t = FakeTransport(handler)
        rail = OnceRail("k", transport=t)

        def fn(ctx):
            raise RuntimeError("card_declined")

        with self.assertRaises(RuntimeError):
            rail.run_once(fn, commit_failure_on_error=lambda e: "err_card_declined", **ACTION)
        self.assertEqual(t.calls[2]["body"]["outcome"], "failed")
        self.assertEqual(t.calls[2]["body"]["provider_receipt_id"], "err_card_declined")



class ClaimTests(unittest.TestCase):
    def test_sync_claim_posts_claim_path(self):
        def handler(c, calls):
            return 200, {
                "action_id": "act/9",
                "status": "proceed",
                "commit_token": "oct_claimed",
                "payload_hash": "h9",
                "expires_at": "2026-12-25T22:00:00.000Z",
            }

        t = FakeTransport(handler)
        rail = OnceRailClient("agent_key", transport=t, workspace_id="ws_1")
        claimed = rail.claim("act/9", payload_hash="h9")
        self.assertEqual(claimed["status"], "proceed")
        self.assertEqual(claimed["commit_token"], "oct_claimed")
        self.assertEqual(claimed["payload_hash"], "h9")
        self.assertEqual(t.calls[0]["method"], "POST")
        self.assertEqual(t.calls[0]["url"], "https://oncerail.com/v1/actions/act%2F9/claim")
        self.assertEqual(t.calls[0]["headers"]["Authorization"], "Bearer agent_key")
        self.assertEqual(t.calls[0]["headers"]["X-OnceRail-Workspace"], "ws_1")
        self.assertEqual(t.calls[0]["body"], {"payload_hash": "h9"})

    def test_sync_claim_conflict(self):
        t = FakeTransport(lambda c, calls: (409, {"error": "invalid_state", "message": "Action is not approved or the commit token was already claimed."}))
        rail = OnceRailClient("agent_key", transport=t)
        with self.assertRaises(OnceRailError) as ctx:
            rail.claim("act_9", payload_hash="h9")
        self.assertEqual(ctx.exception.status, 409)
        self.assertEqual(ctx.exception.code, "invalid_state")

    def test_async_claim_success_and_conflict(self):
        import asyncio

        def ok(c, calls):
            return 200, {"action_id": "act_9", "status": "proceed", "commit_token": "oct_claimed", "payload_hash": "h9", "expires_at": None}

        rail = AsyncOnceRailClient("agent_key", transport=FakeTransport(ok))
        claimed = asyncio.run(rail.claim("act_9", payload_hash="h9"))
        self.assertEqual(claimed["commit_token"], "oct_claimed")
        self.assertEqual(claimed["status"], "proceed")

        bad = AsyncOnceRailClient("agent_key", transport=FakeTransport(lambda c, calls: (409, {"error": "conflict", "message": "already claimed"})))
        with self.assertRaises(OnceRailError) as ctx:
            asyncio.run(bad.claim("act_9", payload_hash="h9"))
        self.assertEqual(ctx.exception.status, 409)

    def test_run_once_claims_approved_duplicate(self):
        def handler(c, calls):
            if c["url"].endswith("/check"):
                return 200, {"status": "duplicate", "action_id": "act_9", "provider_receipt_id": None, "original_timestamp": "t", "action_status": "approved", "payload_hash": "h9"}
            if c["method"] == "GET":
                return 200, {"action_id": "act_9", "status": "approved", "policy_decision": "awaiting_approval", "payload_hash": "h9"}
            if c["url"].endswith("/claim"):
                return 200, {"action_id": "act_9", "status": "proceed", "commit_token": "oct_claimed", "payload_hash": "h9", "expires_at": None}
            return 200, {"action_id": "act_9", "status": "committed", "rollback_token": "ort_9"}

        t = FakeTransport(handler)
        rail = OnceRail("k", transport=t)
        runs = []
        out = rail.run_once(lambda ctx: runs.append(1) or {"provider_receipt_id": "re_9"}, **ACTION)
        self.assertEqual(out["status"], "executed")
        self.assertEqual(runs, [1])
        commit_calls = [c for c in t.calls if c["url"].endswith("/commit")]
        self.assertEqual(commit_calls[0]["body"]["commit_token"], "oct_claimed")

    def test_run_once_does_not_execute_when_claim_conflicts(self):
        def handler(c, calls):
            if c["url"].endswith("/check"):
                return 200, {"status": "duplicate", "action_id": "act_9", "provider_receipt_id": None, "original_timestamp": "t", "action_status": "approved", "payload_hash": "h9"}
            if c["method"] == "GET":
                return 200, {"action_id": "act_9", "status": "approved", "policy_decision": "awaiting_approval", "payload_hash": "h9"}
            if c["url"].endswith("/claim"):
                return 409, {"error": "conflict", "message": "commit token already claimed"}
            return 200, {}

        rail = OnceRail("k", transport=FakeTransport(handler))
        runs = []
        out = rail.run_once(lambda ctx: runs.append(1) or "re", **ACTION)
        self.assertEqual(runs, [])
        self.assertEqual(out["status"], "duplicate")
        self.assertFalse(out["executed"])
        self.assertIn("already claimed", out["reason"])

    def test_async_run_once_proceed(self):
        import asyncio

        def handler(c, calls):
            if c["url"].endswith("/check"):
                return 200, {"status": "proceed", "action_id": "act_1", "payload_hash": "h1"}
            if c["url"].endswith("/claim"):
                return 200, {"status": "proceed", "action_id": "act_1", "commit_token": "oct_1", "payload_hash": "h1"}
            return 200, {"action_id": "act_1", "status": "committed", "rollback_token": "ort_1"}

        rail = AsyncOnceRailClient("k", transport=FakeTransport(handler))

        async def fn(ctx):
            return "re_1"

        out = asyncio.run(rail.run_once(fn, **ACTION))
        self.assertEqual(out["status"], "executed")
        self.assertEqual(out["provider_receipt_id"], "re_1")




import threading
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from oncerail import client as client_module


class BaseUrlSecurityTests(unittest.TestCase):
    def test_rejects_cleartext_remote_base_url(self):
        for bad in ("http://example.com", "http://oncerail.com", "http://localhost.evil.com", "http://192.168.1.10:3000", "ftp://localhost", "oncerail.com"):
            with self.assertRaises(ValueError, msg=bad):
                OnceRail("or_agent_test", base_url=bad)

    def test_accepts_https_and_loopback_http(self):
        for ok in ("https://oncerail.com", "http://localhost:3000", "http://127.0.0.1:8080", "http://[::1]:3000", "HTTP://LOCALHOST:3000"):
            self.assertEqual(OnceRail("or_agent_test", base_url=ok).base_url, ok.rstrip("/"), ok)
        self.assertEqual(OnceRail("or_agent_test").base_url, "https://oncerail.com")

    def test_async_client_validates_base_url(self):
        with self.assertRaises(ValueError):
            AsyncOnceRailClient("or_agent_test", base_url="http://example.com")


class _Recorder(BaseHTTPRequestHandler):
    seen = {}

    def log_message(self, *args):
        pass

    def do_GET(self):
        type(self).seen[self.path] = {k.lower(): v for k, v in self.headers.items()}
        if self.path == "/redirect-other-port":
            self.send_response(302)
            self.send_header("Location", "http://127.0.0.1:%d/landed-cross" % self.server.other_port)
            self.end_headers()
            return
        if self.path == "/redirect-same-origin":
            self.send_response(302)
            self.send_header("Location", "/landed-same")
            self.end_headers()
            return
        body = b'{"ok": true}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class _RecorderB(_Recorder):
    seen = {}


def _serve(cls):
    srv = ThreadingHTTPServer(("127.0.0.1", 0), cls)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv


class RedirectSecurityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.a = _serve(_Recorder)
        cls.b = _serve(_RecorderB)
        cls.a.other_port = cls.b.server_address[1]
        cls.b.other_port = cls.a.server_address[1]

    @classmethod
    def tearDownClass(cls):
        for s in (cls.a, cls.b):
            s.shutdown()
            s.server_close()

    def test_cross_origin_redirect_strips_credentials(self):
        _Recorder.seen.clear()
        _RecorderB.seen.clear()
        rail = OnceRail("or_agent_test", base_url="http://127.0.0.1:%d" % self.a.server_address[1], workspace_id="ws_1")
        self.assertEqual(rail._request("GET", "/redirect-other-port"), {"ok": True})
        self.assertEqual(_Recorder.seen["/redirect-other-port"]["authorization"], "Bearer or_agent_test")
        landed = _RecorderB.seen["/landed-cross"]
        self.assertNotIn("authorization", landed)
        self.assertNotIn("x-oncerail-key", landed)

    def test_same_origin_redirect_keeps_credentials(self):
        _Recorder.seen.clear()
        rail = OnceRail("or_agent_test", base_url="http://127.0.0.1:%d" % self.a.server_address[1])
        self.assertEqual(rail._request("GET", "/redirect-same-origin"), {"ok": True})
        self.assertEqual(_Recorder.seen["/landed-same"]["authorization"], "Bearer or_agent_test")

    def test_redirect_handler_strips_on_host_or_scheme_change(self):
        handler = client_module._SafeRedirectHandler()

        def redirect(src, dst):
            req = urllib.request.Request(src, headers={"Authorization": "Bearer s", "X-OnceRail-Key": "k", "Accept": "application/json"})
            return handler.redirect_request(req, None, 302, "Found", {}, dst)

        def names(r):
            return {n.lower() for n in list(r.headers) + list(r.unredirected_hdrs)}

        cross_host = names(redirect("https://oncerail.com/v1/status", "https://evil.example/steal"))
        self.assertNotIn("authorization", cross_host)
        self.assertNotIn("x-oncerail-key", cross_host)
        self.assertIn("accept", cross_host)

        cross_port = names(redirect("https://oncerail.com/v1/status", "https://oncerail.com:8443/v1/status"))
        self.assertNotIn("authorization", cross_port)

        same = names(redirect("https://oncerail.com/v1/status", "https://oncerail.com/v1/status/"))
        self.assertIn("authorization", same)
        self.assertIn("x-oncerail-key", same)

        with self.assertRaises(urllib.error.HTTPError):
            redirect("https://oncerail.com/v1/status", "http://oncerail.com/v1/status")

if __name__ == "__main__":
    unittest.main()
