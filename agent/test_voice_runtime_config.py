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

    def test_empty_turns_do_not_trigger_anoth¶»§q«^