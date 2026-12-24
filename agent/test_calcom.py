import asyncio
import unittest
from datetime import datetime, timezone

from calcom import CalComClient, CalComError


class CalComAvailabilityTests(unittest.TestCase):
    def test_slots_uses_current_range_contract_and_reschedule_exclusion(self):
        client = CalComClient(
            api_key="test-api-key",
            event_type_id=123,
            event_type_slug=None,
            username=None,
            team_slug=None,
        )
        captured = {}

        async def fake_request(method, path, *, version, params=None, json_body=None):
            captured.update({
                "method": method,
                "path": path,
                "version": version,
                "params": params,
                "json_body": json_body,
            })
            return {
                "data": {
                    "2026-06-01": [{
                        "start": "2026-06-01T09:00:00-04:00",
                        "end": "2026-06-01T09:30:00-04:00",
                    }]
                }
            }

        client._request = fake_request
        result = asyncio.run(client.available_slots(
            datetime(2026, 6, 1, 13, tzinfo=timezone.utc),
            datetime(2026, 6, 1, 18, tzinfo=timezone.utc),
            "America/New_York",
            booking_uid_to_reschedule="booking-123",
        ))

        self.assertEqual(captured["method"], "GET")
        self.assertEqual(captured["path"], "/slots")
        self.assertEqual(captured["version"], "2024-09-04")
        self.assertEqual(captured["params"]["format"], "range")
        self.assertEqual(captured["params"]["timeZone"], "America/New_York")
        self.assertEqual(captured["params"]["bookingUidToReschedule"], "booking-123")
        # The Cal.com data object itself is date-keyed; there is no nested "slots" key.
        self.assertIn("2026-06-01", result)
        self.assertNotIn("slots", result)

    def test_slots_rejects_naive_or_reversed_ranges(self):
        client = CalComClient(
            api_key="test-api-key",
            event_type_id=123,
            event_type_slug=None,
            username=None,
            team_slug=None,
        )
        with self.assertRaises(CalComError):
            asyncio.run(client.available_slots(
                datetime(2026, 6, 1, 9),
                datetime(2026, 6, 1, 10, tzinfo=timezone.utc),
                "UTC",
            ))
        with self.assertRaises(CalComError):
            asyncio.run(client.available_slots(
                datetime(2026, 6, 1, 10, tzinfo=timezone.utc),
                datetime(2026, 6, 1, 9, tzinfo=timezone.utc),
                "UTC",
            ))


if __name__ == "__main__":
    unittest.main()
