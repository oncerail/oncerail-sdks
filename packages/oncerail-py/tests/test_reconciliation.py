
import asyncio
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from oncerail import AsyncOnceRailClient, OnceRail  # noqa: E402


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


class ReconciliationTests(unittest.TestCase):
    def test_claim_sends_claim_ttl_seconds_only_when_set(self):
        t = FakeTransport(lambda c, calls: (200, {
            "action_id": "act_1",
            "status": "proceed",
            "commit_token": "oct_1",
            "payload_hash": "h1",
            "claim_expires_at": "2026-12-27T12:06:06.929Z",
        }))
        rail = OnceRail("agent", transport=t)
        plain = rail.claim("act/1", payload_hash="h1")
        self.assertEqual(plain["claim_expires_at"], "2026-12-27T12:06:06.929Z")
        rail.claim("act/1", claim_ttl_seconds=30, payload_hash="h1")
        self.assertEqual(t.calls[0]["url"], "https://oncerail.com/v1/actions/act%2F1/claim")
        self.assertEqual(t.calls[0]["body"], {"payload_hash": "h1"})
        self.assertEqual(t.calls[1]["body"], {"payload_hash": "h1", "claim_ttl_seconds": 30})
        self.assertEqual(t.calls[1]["headers"]["Authorization"], "Bearer agent")

    def test_list_reconciliation_uses_approver_key(self):
        t = FakeTransport(lambda c, calls: (200, {"actions": [{"action_id": "act_r", "status": "needs_reconciliation"}]}))
        rail = OnceRail("agent", transport=t)
        with self.assertRaises(ValueError) as cm:
            rail.list_reconciliation()
        self.assertIn("approver_key", str(cm.exception))
        with self.assertRaises(ValueError):
            rail.list_reconciliation("")
        self.assertEqual(t.calls, [])
        listed = rail.list_reconciliation("approver")
        self.assertEqual(listed["actions"][0]["status"], "needs_reconciliation")
        self.assertEqual(t.calls[0]["method"], "GET")
        self.assertEqual(t.calls[0]["url"], "https://oncerail.com/v1/reconciliation")
        self.assertEqual(t.calls[0]["headers"]["Authorization"], "Bearer approver")

    def test_reconcile_posts_body_with_approver_key(self):
        t = FakeTransport(lambda c, calls: (200, {"action_id": "act_r", "status": "committed"}))
        rail = OnceRail("agent", transport=t)
        with self.assertRaises(ValueError) as cm:
            rail.reconcile("act_r", "reconciled_succeeded")
        self.assertIn("approver_key", str(cm.exception))
        self.assertEqual(t.calls, [])
        out = rail.reconcile(
            "act/r",
            "reconciled_failed",
            approver_key="approver",
            owner="finance",
            provider_evidence="lookup-1",
            provider_receipt_id="re_9",
            notes="no provider write",
        )
        self.assertEqual(out["status"], "committed")
        self.assertEqual(t.calls[0]["method"], "POST")
        self.assertEqual(t.calls[0]["url"], "https://oncerail.com/v1/actions/act%2Fr/reconcile")
        self.assertEqual(t.calls[0]["headers"]["Authorization"], "Bearer approver")
        self.assertEqual(t.calls[0]["body"], {
            "owner": "finance",
            "provider_evidence": "lookup-1",
            "resolution": "reconciled_failed",
            "provider_receipt_id": "re_9",
            "notes": "no provider write",
        })

    def test_async_reconciliation_methods(self):
        t = FakeTransport(lambda c, calls: (200, {"actions": [], "action_id": "act_1", "status": "proceed"}))
        rail = AsyncOnceRailClient("agent", transport=t)

        async def run():
            await rail.claim("act_1", claim_ttl_seconds=5, payload_hash="h1")
            with self.assertRaises(ValueError):
                await rail.list_reconciliation()
            await rail.list_reconciliation("approver")
            await rail.reconcile("act_1", "reconciled_rolled_back", approver_key="approver", owner="ops")

        asyncio.run(run())
        self.assertEqual(t.calls[0]["body"], {"payload_hash": "h1", "claim_ttl_seconds": 5})
        self.assertEqual(t.calls[1]["url"], "https://oncerail.com/v1/reconciliation")
        self.assertEqual(t.calls[1]["headers"]["Authorization"], "Bearer approver")
        self.assertEqual(t.calls[2]["body"], {"owner": "ops", "resolution": "reconciled_rolled_back"})
        self.assertEqual(t.calls[2]["headers"]["Authorization"], "Bearer approver")


if __name__ == "__main__":
    unittest.main()
