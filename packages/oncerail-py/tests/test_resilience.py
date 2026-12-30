import json
import os
import socket
import sys
import unittest
import urllib.error

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from oncerail import OnceRail, OnceRailError, OnceRailUnavailableError  # noqa: E402

ACTION = dict(
    idempotency_key="crm_update_42",
    agent_id="crm-agent",
    action_type="crm.update",
    target_ref="contact_42",
    summary="Update contact 42",
)


class Transport:
    def __init__(self, handler):
        self.handler = handler
        self.calls = []

    def __call__(self, method, url, headers, body):
        self.calls.append({"method": method, "url": url, "body": json.loads(body.decode()) if body else None})
        out = self.handler(url)
        if isinstance(out, BaseException):
            raise out
        status, payload = out
        return status, {}, json.dumps(payload).encode()


def respond(status, payload):
    return lambda url: (status, payload)


def raises(exc):
    return lambda url: exc


class ResilienceTests(unittest.TestCase):
    def test_defaults(self):
        rail = OnceRail("k", transport=respond(200, {}))
        self.assertEqual(rail.timeout_seconds, 5.0)
        self.assertEqual(rail.timeout, 5.0)
        self.assertEqual(rail.on_unavailable, "fail_closed")
        self.assertEqual(OnceRail("k", timeout=12, transport=respond(200, {})).timeout_seconds, 12)
        self.assertEqual(OnceRail("k", timeout=12, timeout_seconds=3, transport=respond(200, {})).timeout_seconds, 3)
        with self.assertRaises(ValueError):
            OnceRail("k", on_unavailable="ignore")
        with self.assertRaises(ValueError):
            OnceRail("k", mode="audit")
        with self.assertRaises(ValueError):
            OnceRail("k", timeout_seconds=0)

    def test_fail_closed_default_raises_on_503(self):
        rail = OnceRail("k", transport=Transport(respond(503, {"message": "ledger down"})))
        with self.assertRaises(OnceRailError) as cm:
            rail.check(**ACTION)
        self.assertIsInstance(cm.exception, OnceRailUnavailableError)
        self.assertEqual(cm.exception.status, 503)
        self.assertEqual(cm.exception.reason, "http_5xx")
        with self.assertRaises(OnceRailUnavailableError):
            rail.run_once(lambda ctx: "x", **ACTION)

    def test_fail_closed_default_raises_on_timeout_and_connection_error(self):
        rail = OnceRail("k", transport=Transport(raises(socket.timeout("timed out"))))
        with self.assertRaises(OnceRailUnavailableError) as cm:
            rail.check(**ACTION)
        self.assertEqual(cm.exception.reason, "timeout")
        rail = OnceRail("k", transport=Transport(raises(urllib.error.URLError(socket.timeout("timed out")))))
        with self.assertRaises(OnceRailUnavailableError) as cm:
            rail.check(**ACTION)
        self.assertEqual(cm.exception.reason, "timeout")
        rail = OnceRail("k", transport=Transport(raises(urllib.error.URLError(ConnectionRefusedError("refused")))))
        with self.assertRaises(OnceRailUnavailableError) as cm:
            rail.check(**ACTION)
        self.assertEqual(cm.exception.reason, "connection_error")

    def test_fail_open_returns_bypassed_on_503(self):
        rail = OnceRail("k", on_unavailable="fail_open", transport=Transport(respond(503, {"message": "ledger down"})))
        with self.assertLogs("oncerail", level="WARNING"):
            res = rail.check(**ACTION)
        self.assertEqual(res["status"], "bypassed_fail_open")
        self.assertIs(res["bypassed"], True)
        self.assertIn("http_503", res["reason"])
        self.assertEqual(res["http_status"], 503)

    def test_fail_open_returns_bypassed_on_timeout_and_connection_error(self):
        rail = OnceRail("k", on_unavailable="fail_open", transport=Transport(raises(socket.timeout("timed out"))))
        res = rail.check(**ACTION)
        self.assertEqual(res["status"], "bypassed_fail_open")
        self.assertTrue(res["reason"].startswith("timeout"))
        rail = OnceRail("k", on_unavailable="fail_open", transport=Transport(raises(ConnectionResetError("reset"))))
        res = rail.check(**ACTION)
        self.assertEqual(res["status"], "bypassed_fail_open")
        self.assertTrue(res["reason"].startswith("connection_error"))

    def test_fail_open_still_raises_on_401_403_409(self):
        for status in (401, 403, 409):
            t = Transport(respond(status, {"error": "rejected", "message": "rejected %d" % status}))
            rail = OnceRail("k", on_unavailable="fail_open", transport=t)
            with self.assertRaises(OnceRailError) as cm:
                rail.check(**ACTION)
            self.assertEqual(cm.exception.status, status)
            self.assertNotIsInstance(cm.exception, OnceRailUnavailableError)
            ran = []
            with self.assertRaises(OnceRailError):
                rail.run_once(lambda ctx: ran.append(1) or "x", **ACTION)
            self.assertEqual(ran, [])

    def test_fail_open_does_not_bypass_5xx_on_commit_or_claim(self):
        rail = OnceRail("k", on_unavailable="fail_open", transport=Transport(respond(502, {"message": "bad gateway"})))
        with self.assertRaises(OnceRailUnavailableError):
            rail.commit("act_1", "t", "h", "succeeded", "r")
        with self.assertRaises(OnceRailUnavailableError):
            rail.claim("act_1", payload_hash="h")

    def test_run_once_fail_open_runs_side_effect_unrecorded(self):
        t = Transport(respond(500, {"message": "boom"}))
        rail = OnceRail("k", on_unavailable="fail_open", transport=t)
        seen = {}
        out = rail.run_once(lambda ctx: seen.update(ctx) or {"id": "crm_1"}, **ACTION)
        self.assertEqual(out["status"], "executed")
        self.assertTrue(out["bypassed"])
        self.assertEqual(out["provider_receipt_id"], "crm_1")
        self.assertIsNone(seen["commit_token"])
        self.assertEqual(len(t.calls), 1)

    def test_mode_shadow_sent_in_payload(self):
        t = Transport(respond(200, {"status": "proceed", "action_id": "a", "commit_token": "t", "payload_hash": "h"}))
        plain = OnceRail("k", transport=t)
        plain.check(**ACTION)
        self.assertNotIn("mode", t.calls[0]["body"])
        shadow = OnceRail("k", mode="shadow", transport=t)
        shadow.check(**ACTION)
        self.assertEqual(t.calls[1]["body"]["mode"], "shadow")
        shadow.check(mode="enforce", **ACTION)
        self.assertEqual(t.calls[2]["body"]["mode"], "enforce")
        plain.check(mode="shadow", **ACTION)
        self.assertEqual(t.calls[3]["body"]["mode"], "shadow")
        with self.assertRaises(ValueError):
            plain.check(mode="audit", **ACTION)

    def test_shadow_allows_execution_on_shadow_allowed(self):
        t = Transport(respond(200, {
            "status": "shadow_allowed", "decision": "shadow_allowed", "shadow": True,
            "would_be_status": "awaiting_approval", "action_id": "act_s", "payload_hash": "h",
            "receipt_url": "https://oncerail.com/receipts/tok_s",
        }))
        rail = OnceRail("k", mode="shadow", transport=t)
        ran = []
        out = rail.run_once(lambda ctx: ran.append(1) or "crm_2", mode="shadow", **ACTION)
        self.assertEqual(ran, [1])
        self.assertEqual(out["status"], "executed")
        self.assertTrue(out["shadow"])
        self.assertIsNone(out["commit"])
        self.assertEqual(out["receipt_url"], "https://oncerail.com/receipts/tok_s")
        self.assertEqual(t.calls[0]["body"]["mode"], "shadow")
        self.assertTrue(any(call["url"].endswith("/claim") for call in t.calls))

    def test_shadow_executes_when_server_reports_would_be_denied_with_shadow_flag(self):
        for status in ("denied", "awaiting_approval"):
            t = Transport(respond(200, {"status": status, "shadow": True, "action_id": "a", "payload_hash": "h"}))
            rail = OnceRail("k", transport=t)
            ran = []
            out = rail.run_once(lambda ctx: ran.append(1) or "ok", mode="shadow", **ACTION)
            self.assertEqual(ran, [1], status)
            self.assertEqual(out["status"], "executed")

    def test_shadow_with_commit_token_commits_and_duplicates_do_not_rerun(self):
        def handler(url):
            if url.endswith("/check"):
                return 200, {"status": "proceed", "shadow": True, "action_id": "act_c", "commit_token": "oct", "payload_hash": "h"}
            return 200, {"action_id": "act_c", "status": "committed", "rollback_token": "ort"}
        t = Transport(handler)
        rail = OnceRail("k", mode="shadow", transport=t)
        out = rail.run_once(lambda ctx: "re_9", **ACTION)
        self.assertEqual(out["status"], "executed")
        self.assertTrue(out["shadow"])
        self.assertEqual(out["rollback_token"], "ort")
        self.assertEqual(len(t.calls), 2)

        t = Transport(respond(200, {"status": "duplicate", "shadow": True, "action_id": "a", "payload_hash": "h",
                                    "provider_receipt_id": "re_9", "action_status": "committed"}))
        rail = OnceRail("k", mode="shadow", transport=t)
        ran = []
        dup = rail.run_once(lambda ctx: ran.append(1) or "x", **ACTION)
        self.assertEqual(ran, [])
        self.assertEqual(dup["status"], "duplicate")

    def test_enforce_still_blocks_denied(self):
        t = Transport(respond(200, {"status": "denied", "action_id": "a", "payload_hash": "h"}))
        rail = OnceRail("k", mode="enforce", transport=t)
        out = rail.run_once(lambda ctx: "x", **ACTION)
        self.assertEqual(out["status"], "denied")
        self.assertEqual(t.calls[0]["body"]["mode"], "enforce")

    def test_receipt_url_exposed(self):
        def handler(url):
            if url.endswith("/commit"):
                return 200, {"action_id": "a", "status": "committed", "receipt_url": "https://oncerail.com/receipts/tok"}
            if url.endswith("/claim"):
                return 200, {"status": "proceed", "action_id": "a", "commit_token": "t", "payload_hash": "h"}
            return 200, {"status": "proceed", "action_id": "a", "payload_hash": "h",
                         "receipt_url": "https://oncerail.com/receipts/tok"}
        rail = OnceRail("k", transport=Transport(handler))
        check = rail.check(**ACTION)
        self.assertEqual(check["receipt_url"], "https://oncerail.com/receipts/tok")
        self.assertEqual(check["receiptUrl"], "https://oncerail.com/receipts/tok")
        out = rail.run_once(lambda ctx: "re", **ACTION)
        self.assertEqual(out["receiptUrl"], "https://oncerail.com/receipts/tok")

    def test_async_client_accepts_new_options(self):
        import asyncio
        from oncerail import AsyncOnceRailClient
        t = Transport(respond(503, {"message": "down"}))
        rail = AsyncOnceRailClient("k", timeout_seconds=2, on_unavailable="fail_open", mode="shadow", transport=t)
        res = asyncio.run(rail.check(**ACTION))
        self.assertEqual(res["status"], "bypassed_fail_open")
        self.assertEqual(t.calls[0]["body"]["mode"], "shadow")
        self.assertEqual(rail._sync.timeout_seconds, 2)


if __name__ == "__main__":
    unittest.main()
