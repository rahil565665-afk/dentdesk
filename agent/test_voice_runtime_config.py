import os
import unittest
from unittest.mock import patch

from main import (
    DEFAULT_GEMINI_TEXT_MODEL,
    VOICE_LLM_MAX_TOKENS,
    VOICE_LLM_RETRY_TIMEOUT_SECONDS,
    VOICE_LLM_STREAM_IDLE_TIMEOUT_SECONDS,
    VOICE_USER_TURN_STOP_TIMEOUT_SECONDS,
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

    def test_gemini_clients_disable_hidden_sdk_retries(self):
        from pathlib import Path

        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        self.assertEqual(source.count('http_options={"retry_options": {"attempts": 1}}'), 2)
        self.assertIn("RateLimitRetryGeminiTTSService", source)
        self.assertIn("GEMINI_TTS_DEFAULT_COOLDOWN_SECONDS", Path(__file__).with_name("voice_tts.py").read_text(encoding="utf-8"))

    def test_timeout_retry_budget_is_explicit(self):
        self.assertEqual(VOICE_LLM_RETRY_TIMEOUT_SECONDS, 5.0)
        self.assertEqual(VOICE_LLM_STREAM_IDLE_TIMEOUT_SECONDS, 8.0)


if __name__ == "__main__":
    unittest.main()
