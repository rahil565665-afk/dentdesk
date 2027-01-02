import os
import unittest
from unittest.mock import patch

from main import (
    DEFAULT_GEMINI_TEXT_MODEL,
    VOICE_LLM_MAX_TOKENS,
    VOICE_LLM_RETRY_TIMEOUT_SECONDS,
    VOICE_LLM_STREAM_IDLE_TIMEOUT_SECONDS,
    VOICE_USER_TURN_STOP_TIMEOUT_SECONDS,
    LIVE_VAD_STOP_SECONDS,
    _caller_explicitly_confirmed_booking,
    _finish_call_is_authorized,
    _google_llm_settings,
    _legal_intake_prompt_context,
    _voice_user_aggregator_params,
)


class VoiceRuntimeConfigTests(unittest.TestCase):
    def test_default_model_uses_minimal_thinking_for_realtime_intake(self):
        with patch.dict(os.environ, {"GEMINI_TEXT_MODEL": ""}):
            model, settings = _google_llm_settings("Firm-approved intake instructions")
        self.assertEqual(model, DEFAULT_GEMINI_TEXT_MODEL)
        self.assertEqual(model, "gemini-3.5-flash-lite")
        self.assertEqual(settings.model, model)
        self.assertEqual(settings.max_tokens, VOICE_LLM_MAX_TOKENS)
        self.assertEqual(settings.thinking.thinking_level, "minimal")

    def test_explicit_model_override_is_preserved(self):
        with patch.dict(os.environ, {"GEMINI_TEXT_MODEL": "gemini-3.8-flash"}):
            model, settings = _google_llm_settings("Firm-approved intake instructions")
        self.assertEqual(model, "gemini-3.8-flash")
        self.assertEqual(settings.model, model)
        self.assertNotEqual(getattr(settings.thinking, 'thinking_level', None), 'minimal')

    def test_empty_turns_do_not_trigger_another_llm_response(self):
        params = _voice_user_aggregator_params()
        self.assertIsNone(params.empty_user_turn)
        self.assertEqual(params.user_turn_stop_timeout, VOICE_USER_TURN_STOP_TIMEOUT_SECONDS)
        self.assertEqual(VOICE_USER_TURN_STOP_TIMEOUT_SECONDS, 5.0)

    def test_voice_turns_keep_vad_primary_and_final_transcript_fallback(self):
        params = _voice_user_aggregator_params()
        strategies = params.user_turn_strategies.start
        self.assertEqual(len(strategies), 2)
        self.assertEqual(type(strategies[0]).__name__, "VADUserTurnStartStrategy")
        self.assertEqual(type(strategies[1]).__name__, "TranscriptionUserTurnStartStrategy")
        self.assertFalse(strategies[1]._use_interim)

    def test_live_vad_uses_200ms_default_without_shortening_safety_timeout(self):
        self.assertEqual(LIVE_VAD_STOP_SECONDS, 0.2)
        self.assertEqual(VOICE_USER_TURN_STOP_TIMEOUT_SECONDS, 5.0)

    def test_please_go_ahead_after_fragmented_appointment_readback_is_booking_consent(self):
        messages = [
            {
                "role": "assistant",
                "content": (
                    "To confirm, you want to book your consultation for Monday, January 4, 2027, "
                    "at 1:30 PM Eastern Time? I have your contact details as Jacob, "
                    "jacob5@gmail.com, and phone number +1 333 444 5556."
                ),
            },
            {"role": "user", "content": "Yeah, it's correct."},
            {"role": "user", "content": "Please go ahead."},
        ]
        self.assertTrue(_caller_explicitly_confirmed_booking(messages))

    def test_please_go_ahead_after_contact_confirmation_alone_is_not_booking_consent(self):
        messages = [
            {"role": "assistant", "content": "Your phone number is +1 333 444 5556. Is that correct?"},
            {"role": "user", "content": "Please go ahead."},
        ]
        self.assertFalse(_caller_explicitly_confirmed_booking(messages))

    def test_vague_slot_acceptance_is_not_booking_consent(self):
        messages = [
            {"role": "assistant", "content": "Monday, January 4 at 1:30 PM is available. Does that time work?"},
            {"role": "user", "content": "That works."},
        ]
        self.assertFalse(_caller_explicitly_confirmed_booking(messages))

    def test_explicit_final_booking_question_can_follow_contact_confirmation_as_a_separate_turn(self):
        messages = [
            {"role": "assistant", "content": "Your consultation is Monday, January 4, 2027 at 1:30 PM Eastern."},
            {"role": "user", "content": "Yeah, that is correct."},
            {"role": "assistant", "content": "Would you like me to book this consultation now?"},
            {"role": "user", "content": "Please go ahead."},
        ]
        self.assertTrue(_caller_explicitly_confirmed_booking(messages))

    def test_old_booking_question_cannot_authorize_new_contact_readback(self):
        messages = [
            {"role": "assistant", "content": "Please confirm your consultation booking for Monday at 1:30 PM."},
            {"role": "user", "content": "No, not now."},
            {"role": "assistant", "content": "Your phone number is 333-444-5556. Is that correct?"},
            {"role": "user", "content": "Please go ahead."},
        ]
        self.assertFalse(_caller_explicitly_confirmed_booking(messages))

    def test_yes_please_book_it_still_confirms_an_explicitly_referenced_slot(self):
        messages = [
            {"role": "assistant", "content": "Would you like me to book this time?"},
            {"role": "user", "content": "Yes, please book it."},
        ]
        self.assertTrue(_caller_explicitly_confirmed_booking(messages))

    def test_direct_hang_up_requires_farewell_but_not_an_extra_closure_question(self):
        messages = [
            {"role": "user", "content": "Hang up."},
            {"role": "assistant", "content": "Thank you for calling. Goodbye."},
        ]
        self.assertTrue(_finish_call_is_authorized(messages))
        self.assertFalse(_finish_call_is_authorized([{"role": "user", "content": "Hang up."}]))

    def test_hang_up_ignores_a_short_noise_fragment_after_the_spoken_goodbye(self):
        messages = [
            {"role": "user", "content": "Hang up."},
            {"role": "assistant", "content": "Thank you for contacting Northstar Legal Group. Goodbye."},
            {"role": "user", "content": "Limate"},
            {"role": "assistant", "content": "Thank you for calling Northstar Legal Group. Have a good day."},
        ]
        self.assertTrue(_finish_call_is_authorized(messages))

    def test_hang_up_does_not_close_when_the_caller_changes_their_mind(self):
        messages = [
            {"role": "user", "content": "Hang up."},
            {"role": "assistant", "content": "Thank you for calling. Goodbye."},
            {"role": "user", "content": "Wait, don't hang up. I have another question."},
        ]
        self.assertFalse(_finish_call_is_authorized(messages))

    def test_normal_closure_still_requires_question_and_spoken_goodbye(self):
        messages = [
            {"role": "assistant", "content": "Is there anything else I can help you with today?"},
            {"role": "user", "content": "Nothing else, thank you."},
            {"role": "assistant", "content": "Thank you for calling. Goodbye."},
        ]
        self.assertTrue(_finish_call_is_authorized(messages))
        self.assertFalse(_finish_call_is_authorized([
            {"role": "user", "content": "Nothing else, thank you."},
            {"role": "assistant", "content": "Goodbye."},
        ]))

    def test_booking_intent_skips_irrelevant_screening_and_asks_one_field_at_a_time(self):
        prompt = _legal_intake_prompt_context({
            "tenant_id": "00000000-0000-4000-8000-000000000001",
            "firm_name": "Northstar Legal",
            "timezone": "America/New_York",
        })
        self.assertIn("A direct request to book an appointment", prompt)
        self.assertIn("Ask exactly ONE question", prompt)
        self.assertIn("Never combine callback number", prompt)
        self.assertIn("and email", prompt)
        self.assertIn("collect consecutive fragments as one answer", prompt)
        self.assertIn("Would you like me to book this consultation now?", prompt)
        self.assertIn('If the caller directly says "hang up"', prompt)

    def test_prompt_does_not_reconfirm_contact_details_after_they_are_verified(self):
        prompt = _legal_intake_prompt_context({
            "tenant_id": "00000000-0000-4000-8000-000000000001",
            "firm_name": "Northstar Legal",
            "timezone": "America/New_York",
        })
        self.assertIn("Once the caller has supplied a field and you have confirmed it, treat it as collected", prompt)
        self.assertIn("do not repeat it or ask for another confirmation", prompt)
        self.assertIn("Use varied, brief acknowledgements", prompt)
        self.assertIn("do not offer the same slot again", prompt.lower())

    def test_timeout_retry_budget_is_explicit(self):
        self.assertEqual(VOICE_LLM_RETRY_TIMEOUT_SECONDS, 5.0)
        self.assertEqual(VOICE_LLM_STREAM_IDLE_TIMEOUT_SECONDS, 8.0)


if __name__ == "__main__":
    unittest.main()
