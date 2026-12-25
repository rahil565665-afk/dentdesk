import os
import unittest
from unittest.mock import patch

from main import (
    DEFAULT_GEMINI_TEXT_MODEL,
    VOICE_LLM_MAX_TOKENS,
    VOICE_LLM_RETRY_TIMEOUT_SECONDS,
    VOICE_LLM_STREAM_IDLE_TIMEOUT_SECONDS,
    VOICE_USER_TURN_STOP_TIMEOUT_SECONDS,
    CARTESIA_ENABLE_EAGER_END_OF_TURN,
    _google_llm_settings,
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
        self.assertEqual(VOICE_USER_TURN_STOP_TIMEOUT_SECONDS, 1.5)

    def test_cartesia_eager_end_of_turn_is_enabled(self):
        self.assertTrue(CARTESIA_ENABLE_EAGER_END_OF_TURN)

    def test_timeout_retry_budget_is_explicit(self):
        self.assertEqual(VOICE_LLM_RETRY_TIMEOUT_SECONDS, 5.0)
        self.assertEqual(VOICE_LLM_STREAM_IDLE_TIMEOUT_SECONDS, 20.0)


if __name__ == "__main__":
    unittest.main()
