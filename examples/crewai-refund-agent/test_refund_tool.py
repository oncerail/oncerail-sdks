"""Self-contained tests for the CrewAI refund tool.

Runs a local mock OnceRail ledger on 127.0.0.1 and a fake Stripe refund function.
No network access, no pip installs, no CrewAI install needed:

    python3 -m unittest discover -s examples/crewai-refund-agent -v
"""
import json
import os
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "..", "packages", "oncerail-py"))

from oncerail import OnceRail  # noqa: E402
import refund_tool  # noqa: E402
from refund_tool import OnceRailStripeRefundTool, PolicyDenied, resume_after_approval  # noqa: E402


class MockLedger:
    """In-memory stand-in for the OnceRail API, following the live status flow."""

    def __init__(self):
        self.lock = threading.Lock()
        self.actions = {}
        self.by_key = {}
        self.requests = []
        self.seq = 0

    def decide(self, action_id, decision):
        with self.lock:
            self.actions[action_id]["status"] = decision

    def handle(self, method, path, body):
        with self.lock:
            self.requests.append((method, path, body))
            if method == "POST" and path == "/v1/actions/check":
                return self._check(body)
            parts = path.strip("/").split("/")
            if len(parts) >= 3 and parts[:2] == ["v1", "actions"]:
                action = self.actions.get(parts[2])
                if action is None:
                    return 404, {"error": "not_found", "message": "Action not found"}
                if method == "GET" and len(parts) == 3:
                    return 200, dict(action, audit_events=[], hash_chain_valid=True)
                if method == "POST" and parts[3:] == ["claim"]:
                    return self._claim(action)
                if method == "POST" and parts[3:] == ["commit"]:
                    return self._commit(action, body)
            return 404, {"error": "not_found"}

    def _check(self, body):
        key = body["idempotency_key"]
        amount = (body.get("metadata") or {}).get("amount", 0)
        if key in self.by_key:
            a = self.actions[self.by_key[key]]
            if a["status"] == "awaiting_approval":
                return 200, {"status": "awaiting_approval", "action_id": a["action_id"], "approval_id": a["approval_id"],
                             "payload_hash": a["payload_hash"], "expires_at": "2026-12-27T00:00:00.000Z", "duplicate_check": True}
            return 200, {"status": "duplicate", "action_id": a["action_id"], "payload_hash": a["payload_hash"],
                         "provider_receipt_id": a["provider_receipt_id"], "action_status": a["status"],
                         "original_timestamp": "2026-12-26T10:00:00.000Z"}
        self.seq += 1
        aid = "act_%d" % self.seq
        a = {"action_id": aid, "idempotency_key": key, "payload_hash": "hash_%d" % self.seq, "status": "locked",
             "provider_receipt_id": None, "commit_token": None, "claimed": False, "policy_decision": None}
        self.actions[aid] = a
        self.by_key[key] = aid
        if amount >= 1000:
            a["status"] = "denied"
            a["policy_reason"] = "Denied: amount exceeds workspace limit."
            return 200, {"status": "denied", "action_id": aid, "payload_hash": a["payload_hash"], "policy_reason": a["policy_reason"]}
        if amount >= 100:
            a["status"] = "awaiting_approval"
            a["policy_decision"] = "awaiting_approval"
            a["approval_id"] = "apr_%d" % self.seq
            return 200, {"status": "awaiting_approval", "action_id": aid, "approval_id": a["approval_id"],
                         "payload_hash": a["payload_hash"], "expires_at": "2026-12-27T00:00:00.000Z",
                         "policy_reason": "Human approval required: amount >= 100."}
        a["commit_token"] = "oct_%d" % self.seq
        return 200, {"status": "proceed", "action_id": aid, "commit_token": a["commit_token"], "payload_hash": a["payload_hash"]}

    def _claim(self, a):
        if a["status"] != "approved" or a["claimed"]:
            return 409, {"error": "claim_conflict", "message": "Action is not approved or the token was already claimed."}
        a["claimed"] = True
        a["status"] = "locked"
        a["commit_token"] = "oct_claim_" + a["action_id"]
        return 200, {"action_id": a["action_id"], "status": "proceed", "commit_token": a["commit_token"],
                     "payload_hash": a["payload_hash"], "expires_at": None}

    def _commit(self, a, body):
        if a["status"] != "locked" or body.get("commit_token") != a["commit_token"]:
            return 409, {"error": "invalid_commit_token", "message": "Commit token is invalid or already used."}
        if body.get("payload_hash") != a["payload_hash"]:
            return 409, {"error": "payload_hash_mismatch", "message": "payload_hash does not match the locked action."}
        a["status"] = "committed" if body["outcome"] == "succeeded" else "failed"
        a["provider_receipt_id"] = body["provider_receipt_id"]
        a["commit_token"] = None
        return 200, dict(a, rollback_token="ort_" + a["action_id"])


class FakeStripe:
    def __init__(self):
        self.calls = []

    def __call__(self, charge_id, amount, currency):
        self.calls.append((charge_id, amount, currency))
        return {"id": "re_%s_%d" % (charge_id, len(self.calls)), "status": "succeeded"}


class CrewAIRefundToolTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.ledger = MockLedger()
        ledger = cls.ledger

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _serve(self):
                length = int(self.headers.get("content-length") or 0)
                raw = self.rfile.read(length) if length else b""
                body = json.loads(raw.decode("utf-8")) if raw else None
                if self.headers.get("authorization") != "Bearer oak_test_agent":
                    status, payload = 401, {"error": "unauthorized"}
                else:
                    status, payload = ledger.handle(self.command, self.path.split("?")[0], body)
                data = json.dumps(payload).encode("utf-8")
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            do_GET = _serve
            do_POST = _serve

        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.base_url = "http://127.0.0.1:%d" % cls.server.server_address[1]

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self):
        self.client = OnceRail("oak_test_agent", base_url=self.base_url)
        self.stripe = FakeStripe()
        self.tool = OnceRailStripeRefundTool(refund_fn=self.stripe, client=self.client)

    def checks_for(self, key):
        return [b for m, p, b in self.ledger.requests if p == "/v1/actions/check" and b["idempotency_key"] == key]

    def resume(self, action_id, charge_id, amount, tool=None):
        return (tool or self.tool).resume_after_approval(action_id, charge_id, amount)

    def test_tool_looks_like_a_crewai_basetool(self):
        self.assertEqual(self.tool.name, "issue_stripe_refund")
        self.assertIn("at most once", self.tool.description)
        self.assertIs(self.tool.args_schema, refund_tool.StripeRefundInput)
        self.assertTrue(callable(self.tool._run))
        self.assertTrue(callable(self.tool.run))
        self.assertIsInstance(self.tool, refund_tool._BaseTool)
        with self.assertRaises(ValueError):
            OnceRailStripeRefundTool(client=self.client)
        # CrewAI calls run(**args); the result is a JSON string the model can read.
        out = json.loads(self.tool.run(charge_id="ch_shape", amount=25))
        self.assertEqual(out["status"], "executed")
        again = json.loads(self.tool.run(charge_id="ch_shape", amount=25))
        self.assertEqual(again["status"], "duplicate")
        self.assertEqual(again["provider_receipt_id"], out["provider_receipt_id"])
        self.assertEqual(len(self.stripe.calls), 1)

    def test_proceed_executes_once_and_commits_receipt(self):
        out = self.tool.execute("ch_proceed", 25)
        self.assertEqual(out["status"], "executed")
        self.assertTrue(out["executed"])
        self.assertEqual(out["via"], "proceed")
        self.assertEqual(out["provider_receipt_id"], "re_ch_proceed_1")
        self.assertEqual(out["rollback_token"], "ort_" + out["action_id"])
        self.assertEqual(self.stripe.calls, [("ch_proceed", 25, "USD")])
        check = self.checks_for("refund_ch_proceed")[0]
        self.assertEqual(check["idempotency_key"], "refund_ch_proceed")
        self.assertEqual(check["agent_id"], "crewai-refund-agent")
        self.assertEqual(check["action_type"], "stripe.refund")
        self.assertEqual(check["target_ref"], "ch_proceed")
        commits = [b for m, p, b in self.ledger.requests if p == "/v1/actions/%s/commit" % out["action_id"]]
        self.assertEqual(len(commits), 1)
        self.assertEqual(commits[0]["payload_hash"], out["payload_hash"])
        self.assertEqual(commits[0]["outcome"], "succeeded")
        self.assertEqual(commits[0]["provider_receipt_id"], "re_ch_proceed_1")
        self.assertTrue(commits[0]["commit_token"].startswith("oct_"))

    def test_duplicate_retry_returns_original_receipt_without_second_refund(self):
        first = self.tool.execute("ch_retry", 25)
        retry = self.tool.execute("ch_retry", 25)
        self.assertEqual(retry["status"], "duplicate")
        self.assertFalse(retry["executed"])
        self.assertEqual(retry["action_id"], first["action_id"])
        self.assertEqual(retry["provider_receipt_id"], first["provider_receipt_id"])
        self.assertEqual(len(self.stripe.calls), 1)
        self.assertEqual(len(self.checks_for("refund_ch_retry")), 2)

    def test_awaiting_approval_pauses_then_claim_and_commit_on_resume(self):
        paused = json.loads(self.tool._run("ch_gate", 250))
        self.assertEqual(paused["status"], "awaiting_approval")
        self.assertTrue(paused["paused"])
        self.assertTrue(paused["action_id"])
        self.assertEqual(paused["approval_url"], self.base_url + "/approvals/" + paused["action_id"])
        self.assertEqual(self.stripe.calls, [])

        still = self.resume(paused["action_id"], "ch_gate", 250)
        self.assertEqual(still["status"], "awaiting_approval")
        again = self.tool.execute("ch_gate", 250)
        self.assertEqual(again["status"], "awaiting_approval")
        self.assertEqual(again["action_id"], paused["action_id"])
        self.assertEqual(self.stripe.calls, [])

        self.ledger.decide(paused["action_id"], "approved")
        done = self.resume(paused["action_id"], "ch_gate", 250)
        self.assertEqual(done["status"], "executed")
        self.assertEqual(done["via"], "approval")
        self.assertEqual(done["provider_receipt_id"], "re_ch_gate_1")
        self.assertEqual(self.stripe.calls, [("ch_gate", 250, "USD")])
        paths = [p for m, p, b in self.ledger.requests]
        self.assertIn("/v1/actions/%s/claim" % paused["action_id"], paths)
        commits = [b for m, p, b in self.ledger.requests if p == "/v1/actions/%s/commit" % paused["action_id"]]
        self.assertEqual(len(commits), 1)
        self.assertEqual(commits[0]["commit_token"], "oct_claim_" + paused["action_id"])
        self.assertEqual(commits[0]["payload_hash"], paused["payload_hash"])

        replay = self.resume(paused["action_id"], "ch_gate", 250)
        self.assertEqual(replay["status"], "duplicate")
        self.assertEqual(replay["provider_receipt_id"], "re_ch_gate_1")
        retry = self.tool.execute("ch_gate", 250)
        self.assertEqual(retry["status"], "duplicate")
        self.assertEqual(retry["provider_receipt_id"], "re_ch_gate_1")
        self.assertEqual(len(self.stripe.calls), 1)

    def test_module_level_resume_after_approval(self):
        paused = self.tool.execute("ch_module", 200)
        self.ledger.decide(paused["action_id"], "approved")
        done = resume_after_approval(self.client, paused["action_id"], "ch_module", 200, refund_fn=self.stripe)
        self.assertEqual(done["status"], "executed")
        self.assertEqual(len(self.stripe.calls), 1)

    def test_retry_after_approval_reports_resume_required_without_refund(self):
        paused = self.tool.execute("ch_reenter", 300)
        self.ledger.decide(paused["action_id"], "approved")
        retry = self.tool.execute("ch_reenter", 300)
        self.assertEqual(retry["status"], "duplicate")
        self.assertTrue(retry["resume_required"])
        self.assertEqual(self.stripe.calls, [])
        done = self.resume(paused["action_id"], "ch_reenter", 300)
        self.assertEqual(done["status"], "executed")
        self.assertEqual(len(self.stripe.calls), 1)

    def test_claim_conflict_409_does_not_execute_twice(self):
        paused = self.tool.execute("ch_race", 400)
        self.ledger.decide(paused["action_id"], "approved")
        winner = self.resume(paused["action_id"], "ch_race", 400)
        self.assertEqual(winner["status"], "executed")
        # Simulate a second worker that read "approved" before the winner claimed.
        self.ledger.actions[paused["action_id"]]["status"] = "approved"
        loser = self.resume(paused["action_id"], "ch_race", 400)
        self.assertEqual(loser["status"], "claim_conflict")
        self.assertFalse(loser["executed"])
        self.assertEqual(len(self.stripe.calls), 1)

    def test_concurrent_resumes_refund_once(self):
        paused = self.tool.execute("ch_conc", 150)
        self.ledger.decide(paused["action_id"], "approved")
        results = []
        lock = threading.Lock()
        barrier = threading.Barrier(6)

        def worker():
            tool = OnceRailStripeRefundTool(refund_fn=self.stripe, client=OnceRail("oak_test_agent", base_url=self.base_url))
            barrier.wait()
            out = tool.resume_after_approval(paused["action_id"], "ch_conc", 150)
            with lock:
                results.append(out)

        threads = [threading.Thread(target=worker) for _ in range(6)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        executed = [r for r in results if r["status"] == "executed"]
        self.assertEqual(len(results), 6)
        self.assertEqual(len(executed), 1)
        self.assertEqual(len(self.stripe.calls), 1)
        self.assertTrue(all(r["status"] in ("executed", "claim_conflict", "duplicate") for r in results))

    def test_rejected_approval_never_refunds(self):
        paused = self.tool.execute("ch_reject", 500)
        self.ledger.decide(paused["action_id"], "rejected")
        out = self.resume(paused["action_id"], "ch_reject", 500)
        self.assertEqual(out["status"], "rejected")
        retry = self.tool.execute("ch_reject", 500)
        self.assertEqual(retry["status"], "rejected")
        self.assertEqual(self.stripe.calls, [])

    def test_denied_returns_policy_denial_or_raises(self):
        out = json.loads(self.tool._run("ch_denied", 5000))
        self.assertEqual(out["status"], "denied")
        self.assertFalse(out["executed"])
        self.assertIn("limit", out["reason"])
        strict = OnceRailStripeRefundTool(refund_fn=self.stripe, client=self.client, raise_on_denied=True)
        with self.assertRaises(PolicyDenied) as cm:
            strict.execute("ch_denied2", 5000)
        self.assertEqual(cm.exception.result["status"], "denied")
        self.assertEqual(self.stripe.calls, [])

    def test_stripe_failure_leaves_lock_held_so_retry_is_duplicate(self):
        def broken(charge_id, amount, currency):
            self.stripe.calls.append((charge_id, amount, currency))
            raise TimeoutError("stripe timeout")

        tool = OnceRailStripeRefundTool(refund_fn=broken, client=self.client)
        with self.assertRaises(TimeoutError):
            tool.execute("ch_timeout", 25)
        retry = self.tool.execute("ch_timeout", 25)
        self.assertEqual(retry["status"], "duplicate")
        self.assertEqual(len(self.stripe.calls), 1)

    def test_invalid_input_is_rejected_before_check(self):
        before = len(self.ledger.requests)
        with self.assertRaises(ValueError):
            self.tool.execute("", 25)
        with self.assertRaises(ValueError):
            self.tool.execute("ch_bad", 0)
        self.assertEqual(len(self.ledger.requests), before)
        self.assertEqual(self.stripe.calls, [])


if __name__ == "__main__":
    unittest.main()
