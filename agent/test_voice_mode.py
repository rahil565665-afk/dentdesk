"""Regression tests for the direct Gemini voice pipeline."""

import unittest

from main import _voice_user_aggregator_params
from pipecat.turns.user_turn_strategies import (
    TranscriptionUserTurnStartStrategy,
    VADUserTurnStartStrategy,
)


class GeminiVoiceTurnStrategyTests(unittest.TestCase):
    def test_audio_turns_keep_vad_start_and_use_final_transcripts_as_fallback(self):
        params = _voice_user_aggregator_params("native", text_only=False)
        self.assertIsNotNone(params.user_turn_strategies)
        self.assertEqual(len(params.user_turn_strategies.start), 2)
        vad_strategy, transcription_strategy = params.user_turn_strategies.start
        self.assertIsInstance(vad_strategy, VADUserTurnStartStrategy)
        self.assertIsInstance(transcription_strategy, TranscriptionUserTurnStartStrategy)
        self.assertFalse(transcription_strategy._use_interim)

    def test_text_only_sessions_do_not_wait_for_audio_transcripts(self):
        params = _voice_user_aggregator_params("native", text_only=True)
        self.assertIsNone(params.user_turn_strategies)
