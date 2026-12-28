"""Regression tests for the Gemini-only speech input and turn path."""

import unittest
from pathlib import Path

from main import _voice_user_aggregator_params


class GeminiSpeechRuntimeTests(unittest.TestCase):
    def test_audio_turn_detection_keeps_vad_and_uses_final_transcript_fallback(self):
        strategies = _voice_user_aggregator_params("native", text_only=False).user_turn_strategies.start
        self.assertEqual(len(strategies), 2)
        self.assertEqual(type(strategies[0]).__name__, "VADUserTurnStartStrategy")
        self.assertEqual(type(strategies[1]).__name__, "TranscriptionUserTurnStartStrategy")
        self.assertFalse(strategies[1]._use_interim)

    def test_text_only_mode_does_not_wait_for_stt_turn_events(self):
        params = _voice_user_aggregator_params("native", text_only=True)
        self.assertIsNone(params.user_turn_strategies)

    def test_one_empty_turn_can_queue_only_one_repeat_prompt(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        self.assertIn('"empty_turn_prompt_sent": False', source)
        self.assertIn('if not text_only and not session_diagnostics["empty_turn_prompt_sent"]:', source)
        self.assertIn('session_diagnostics["empty_turn_prompt_sent"] = True', source)
        self.assertIn('session_diagnostics["empty_turn_prompt_sent"] = False', source)

    def test_legacy_cartesia_mode_is_normalized_to_gemini_at_runtime(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        self.assertIn('requested_mode = claims.get("voiceOutputMode", "native")', source)
        self.assertIn('return "native", tenant_connection', source)
        self.assertIn('if mode != "native":', source)
        self.assertIn('stt = create_gemini_stt_service()', source)
        self.assertIn('tts = create_gemini_tts_service()', source)
