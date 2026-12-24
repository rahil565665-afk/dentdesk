import unittest
from unittest.mock import AsyncMock, patch

from agent.supabase_config import TenantConfigError, update_browser_call_log


CALL_ID = "00000000-0000-4000-8000-000000000001"


class BrowserCallLogTests(unittest.IsolatedAsyncioTestCase):
    async def test_reports_true_only_after_bridge_confirms_the_update(self):
        with patch(
            "agent.supabase_config._bridge_request",
            new_callable=AsyncMock,
            return_value={"ok": True},
        ) as bridge:
            saved = await update_browser_call_log(
                CALL_ID,
                {
                    "transfer_requested": True,
                    "transfer_reason": "Caller requested a person",
                    "status": "transfer_requested",
                },
            )

        self.assertTrue(saved)
        bridge.assert_awaited_once_with(
            "PATCH",
            f"/api/agent/call-logs/{CALL_ID}",
            {
                "transfer_requested": True,
                "transfer_reason": "Caller requested a person",
                "status": "transfer_requested",
            },
        )

    async def test_reports_false_when_bridge_write_fails(self):
        with patch(
            "agent.supabase_config._bridge_request",
            new_callable=AsyncMock,
            side_effect=TenantConfigError("platform unavailable"),
        ):
            saved = await update_browser_call_log(
                CALL_ID,
                {"transfer_requested": True, "status": "transfer_requested"},
            )
        self.assertFalse(saved)

    async def test_rejects_invalid_call_ids_and_fields_without_network(self):
        with patch("agent.supabase_config._bridge_request", new_callable=AsyncMock) as bridge:
            self.assertFalse(await update_browser_call_log("not-a-call-id", {"status": "completed"}))
            self.assertFalse(await update_browser_call_log(CALL_ID, {"private_transcript": "do not store"}))
        bridge.assert_not_awaited()


if __name__ == "__main__":
    unittest.main()
