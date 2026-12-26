"""Text-based receptionist mock scenarios; no microphone or provider credentials required."""

import asyncio
import unittest
from datetime import datetime, timezone

from main import _legal_intake_prompt_context
from mock_conversations import TextOnlyMockReceptionist


class MockConversationTests(unittest.TestCase):
    def setUp(self):
        self.now = datetime(2026, 12, 26, 12, tzinfo=timezone.utc)
        self.config = {
            "tenant_id": "00000000-0000-4000-8000-000000000001",
            "firm_name": "Northstar Legal Group",
            "timezone": "America/New_York",
            "working_hours": {
                "mon": {"enabled": True, "start": "09:00", "end": "17:00"},
                "tue": {"enabled": True, "start": "09:00", "end": "17:00"},
                "wed": {"enabled": True, "start": "09:00", "end": "17:00"},
                "thu": {"enabled": True, "start": "09:00", "end": "17:00"},
                "fri": {"enabled": True, "start": "09:00", "end": "17:00"},
                "sat": {"enabled": False, "start": "09:00", "end": "17:00"},
                "sun": {"enabled": False, "start": "09:00", "end": "17:00"},
            },
        }

    def test_live_prompt_recognizes_direct_booking_intent_without_restarting_intake(self):
        prompt = " ".join(_legal_intake_prompt_context(self.config).split())
        self.assertIn("A direct request to book an appointment", prompt)
        self.assertIn("do not first ask whether it is a new or existing matter", prompt)

    def test_text_mock_direct_booking_then_next_week_and_recheck_returns_real_slots(self):
        receptionist = TextOnlyMockReceptionist(now=self.now)
        direct_reply = asyncio.run(receptionist.caller_turn("I want to book an appointment."))
        next_week_reply = asyncio.run(receptionist.caller_turn(
            "What about next week? Are there any slots open on any day?",
            start="2027-01-03",
            end="2027-01-09",
        ))
        recheck_reply = asyncio.run(receptionist.caller_turn(
            "Can you recheck the calendar?",
            start="2027-01-03",
            end="2027-01-09",
        ))

        self.assertIn("I found these available consultation times", direct_reply)
        self.assertIn("I found these available consultation times", next_week_reply)
        self.assertIn("I found these available consultation times", recheck_reply)
        self.assertEqual(len(receptionist.tool_metrics), 3)
        self.assertGreater(receptionist.tool_metrics[0]["accepted_slot_count"], 0)
        self.assertGreater(receptionist.tool_metrics[1]["accepted_slot_count"], 0)
        self.assertGreater(receptionist.tool_metrics[2]["accepted_slot_count"], 0)
        self.assertIn("CALLER: I want to book an appointment.", receptionist.render_transcript())
        self.assertIn("RECEPTIONIST:", receptionist.render_transcript())

    def test_text_mock_does_not_claim_no_openings_when_provider_slots_are_unparseable(self):
        class BrokenCalendar:
            async def available_slots(self, *_args):
                return {"2027-01-04": [{"start": "2027-01-04T10:00:00-05:00"}]}

        receptionist = TextOnlyMockReceptionist(now=self.now, calendar=BrokenCalendar())
        reply = asyncio.run(receptionist.caller_turn(
            "I want to book an appointment.",
        ))
        self.assertIn("couldn't verify the calendar availability", reply)
        self.assertNotIn("no openings", reply.lower())
        self.assertIn("TOOL DIAGNOSTIC: calendar_slot_schema_mismatch", receptionist.render_transcript())


if __name__ == "__main__":
    unittest.main()
