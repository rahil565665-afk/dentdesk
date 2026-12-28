"""Low-latency retry policy tests for the Google GenAI services used in live calls."""

import os
import unittest
from unittest.mock import patch

from main import (
    DEFAULT_GEMINI_TEXT_MODEL,
    VOICE_GOOGLE_HTTP_TIMEOUT_MS,
    _google_llm_settings,
    _voice_google_http_options,
)


class VoiceGoogleHttpOptionsTests(unittest.TestCase):
    def test_google_sdk_retry_budget_is_bounded_for_live_voice(self):
        options = _voice_google_http_options()
        retries = options.retry_options
        self.assertEqual(options.timeout, VOICE_GOOGLE_HTTP_TIMEOUT_MS)
        self.assertEqual(VOICE_GOOGLE_HTTP_TIMEOUT_MS, 12_000)
        self.assertEqual(retries.attempts, 2)
        self.assertLessEqual(retries.initial_delay, 0.15)
        self.assertLessEqual(retries.max_delay, 0.25)
        self.assertEqual(set(retries.http_status_codes), {408, 500, 502, 503, 504, 529})

    def test_rate_limit_is_not_retried_by_the_sdk(self):
        # The explicit TTS recovery policy owns 429 handling. Excluding it here
        # prevents a second hidden SDK retry loop from adding 1/2/4/8s delays.
        retries = _voice_google_http_options().retry_options
        self.assertNotIn(429, retries.http_status_codes)

    def test_voice_llm_uses_the_supported_recommended_flash_lite_default(self):
        model, settings = _google_llm_settings("Use the configured legal intake system.")
        self.assertEqual(model, DEFAULT_GEMINI_TEXT_MODEL)
        self.assertEqual(model, "gemini-3.5-flash-lite")
        self.assertEqual(settings.max_tokens, 512)
        self.assertEqual(settings.thinking.thinking_level, "minimal")

    def test_explicit_31_flash_lite_override_keeps_minimal_thinking(self):
        with patch.dict(os.environ, {"GEMINI_TEXT_MODEL": "gemini-3.1-flash-lite"}):
            model, settings = _google_llm_settings("Keep the legal intake prompt.")
        self.assertEqual(model, "gemini-3.1-flash-lite")
        self.assertEqual(settings.thinking.thinking_level, "minimal")


if __name__ == "__main__":
    unittest.main()
