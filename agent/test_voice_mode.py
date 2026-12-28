"""Regression tests for the direct Gemini voice pipeline."""

import unittest

from main import _voice_user_aggregator_params
from pipecat.turns.user_start.transcription_user_turn_start_strategy import (
    TranscriptionUserTurnStartStrategy,
)


class GeminiVoiceTurnStrategyTests(unittest.TestCase):
    def test_audio_turns_start_from_final_not_interim_transcriptions(self):
        params = _voice_user_aggregator_params("native", text_only=False)
        self.assertIsNotNone(params.user_turn_strategies)
        self.assertEqual(len(params.user_turn_strategies.start), 1)
        strategy = params.user_turn_strategies.start[0]
        self.assertIsInstance(strategy, TranscriptionUserTurnStartStrategy)
        self.assertFalse(strategy._use_interim)

    def test_text_only_sessions_do_not_wait_for_audio_transcripts(self):
        params = _voice_user_aggregator_params("native", text_only=True)
        self.assertIsNone(params.user_turn_strategies)
