from __future__ import annotations

import unittest

from call_scenario_harness import ScriptedLegalIntakeCall, run_full_call_scenario, run_resume_recovery_scenario
from main import _clean_phone, should_retry_voice_llm_error


class CallScenarioHarnessTests(unittest.TestCase):
    def test_full_offline_call_rehearsal_reaches_one_spoken_consent_booking(self):
        report = run_full_call_scenario()
        self.assertTrue(report["passed"], report)
        self.assertEqual(report["providerCalls"], 0)
        self.assertEqual(report["realCalendarWrites"], 0)
        self.assertTrue(all(report["promptContract"].values()))
        self.assertTrue(all(report["retrySafety"].values()))
        self.assertTrue(report["phoneContract"])
        self.assertTrue(report["bookingContract"])
        self.assertEqual(report["call"]["bookingCount"], 1)
        self.assertFalse(report["browserApprovalRequested"])
        self.assertEqual(report["call"]["availabilityReads"], 2)

    def test_interrupted_booking_rechecks_availability_and_requires_fresh_spoken_consent(self):
        report = run_resume_recovery_scenario()
        self.assertTrue(report["passed"], report)
        self.assertEqual(report["providerCalls"], 0)
        self.assertEqual(report["realCalendarWrites"], 0)
        self.assertTrue(report["noWriteBeforeReconfirmation"])
        self.assertTrue(report["freshAvailabilityCheck"])
        self.assertTrue(report["freshSpokenConsentAccepted"])
        self.assertTrue(report["exactlyOneSimulatedWrite"])
        self.assertFalse(report["call"]["browserApprovalRequested"])
        self.assertEqual(report["call"]["availabilityReads"], 3)
        self.assertEqual(report["call"]["bookingCount"], 1)

    def test_transcript_phone_turn_asks_country_once_then_confirms_normalized_us_number(self):
        call = ScriptedLegalIntakeCall()
        call.caller("I'd like to book an appointment.")
        call.caller("Jordan Reed. My email is jordan@example.test.")
        call.caller("4155550100")
        response = call.caller("America")
        self.assertIn("+14155550100", response)
        self.assertIn("Is that correct?", response)
        self.assertNotIn("Which country", response)
        self.assertEqual(call.phone_country_questions, 1)
        self.assertEqual(call.phone_confirmation_questions, 1)

    def test_identity_turn_accepts_a_volunteered_email_without_asking_for_it_again(self):
        call = ScriptedLegalIntakeCall()
        first = call.caller("I'd like to book a consultation.")
        self.assertEqual(first, "I'd be glad to help schedule a consultation. What is your full name?")
        next_question = call.caller("Jordan Reed")
        self.assertEqual(next_question, "What email address should the firm use to contact you?")
        next_question = call.caller("jordan@example.test")
        self.assertIn("callback phone number", next_question)
        self.assertEqual(call.contact["email"], "jordan@example.test")

    def test_us_country_can_be_used_only_after_explicit_country_answer(self):
        self.assertEqual(_clean_phone("4155550100", "America"), "+14155550100")
        self.assertEqual(_clean_phone("+1 (415) 555-0100"), "+14155550100")
        with self.assertRaises(ValueError):
            _clean_phone("4155550100")
        with self.assertRaises(ValueError):
            _clean_phone("4155550100", "Canada")

    def test_initial_booking_requires_fresh_spoken_confirmation_but_no_browser_approval(self):
        call = ScriptedLegalIntakeCall()
        call.caller("Book a consultation.")
        call.caller("Jordan Reed. My email is jordan@example.test.")
        call.caller("4155550100")
        call.caller("America")
        call.caller("Yes, that's correct.")
        call.caller("A contract dispute.")
        call.caller("New York.")
        call.caller("Example Holdings.")
        call.caller("Yes, please check the next available consultation.")
        self.assertEqual(call.state, "slot_confirmation")
        self.assertEqual(call.calendar.availability_reads, 1)
        self.assertEqual(call.calendar.bookings, [])
        # A vague response is not explicit authorization to book.
        call.caller("That works.")
        self.assertEqual(call.state, "slot_confirmation")
        self.assertEqual(call.calendar.bookings, [])
        call.caller("Yes, please book that time.")
        self.assertEqual(call.state, "booked")
        self.assertEqual(len(call.calendar.bookings), 1)
        self.assertFalse(call.report()["browserApprovalRequested"])

    def test_llm_retry_guard_is_one_shot_and_never_replays_approval_or_writes(self):
        base = {
            "provider": "gemini",
            "error_code": "provider_error",
            "fatal": False,
            "processor_usable": True,
            "retry_count": 0,
            "active_tools": 0,
            "pending_approvals": 0,
            "mutating_tool_used": False,
            "assistant_response_started": False,
            "session_closing": False,
        }
        self.assertTrue(should_retry_voice_llm_error(**base))
        self.assertFalse(should_retry_voice_llm_error(**{**base, "retry_count": 1}))
        self.assertFalse(should_retry_voice_llm_error(**{**base, "pending_approvals": 1}))
        self.assertFalse(should_retry_voice_llm_error(**{**base, "mutating_tool_used": True}))
        self.assertFalse(should_retry_voice_llm_error(**{**base, "active_tools": 1}))
        self.assertFalse(should_retry_voice_llm_error(**{**base, "assistant_response_started": True}))


if __name__ == "__main__":
    unittest.main()
