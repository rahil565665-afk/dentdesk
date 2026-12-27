"""Tests for Cartesia-to-Gemini speech-recognition failover."""

import unittest

from main import CartesiaSTTFailoverStrategy, GeminiFallbackTurnFrameAdapter
from pipecat.frames.frames import (
    ErrorFrame,
    InterimTranscriptionFrame,
    ProposedUserStartedSpeakingFrame,
    ProposedUserStoppedSpeakingFrame,
    TranscriptionFrame,
)
from pipecat.processors.frame_processor import FrameDirection


class FakeService:
    def __init__(self, name: str):
        self.name = name
        self.is_usable = True
        self.queued_frames = []

    async def set_usable(self, value: bool):
        self.is_usable = value

    async def queue_frame(self, frame):
        self.queued_frames.append(frame)


class CartesiaSTTFailoverTests(unittest.IsolatedAsyncioTestCase):
    async def test_nonfatal_cartesia_error_retires_primary_and_switches_to_gemini(self):
        cartesia = FakeService("CartesiaTurnsSTTService")
        gemini = FakeService("GeminiSTTService")
        strategy = CartesiaSTTFailoverStrategy([cartesia, gemini])

        switched = await strategy.handle_error(
            ErrorFrame(error="HTTP 429 quota exceeded", processor=cartesia)
        )

        self.assertIs(switched, gemini)
        self.assertIs(strategy.active_service, gemini)
        self.assertFalse(cartesia.is_usable)
        self.assertTrue(gemini.is_usable)
        self.assertEqual(len(gemini.queued_frames), 1)

    async def test_gemini_backup_error_does_not_switch_back_to_failed_cartesia(self):
        cartesia = FakeService("CartesiaTurnsSTTService")
        gemini = FakeService("GeminiSTTService")
        strategy = CartesiaSTTFailoverStrategy([cartesia, gemini])

        await strategy.handle_error(
            ErrorFrame(error="network connection reset", processor=cartesia)
        )
        gemini.is_usable = False

        switched = await strategy.handle_error(
            ErrorFrame(error="Gemini Live connection failed", processor=gemini)
        )

        self.assertIsNone(switched)
        self.assertIs(strategy.active_service, gemini)
        self.assertFalse(cartesia.is_usable)


class GeminiFallbackTurnFrameAdapterTests(unittest.IsolatedAsyncioTestCase):
    async def test_interim_and_final_transcripts_are_wrapped_in_external_turn_boundaries(self):
        adapter = GeminiFallbackTurnFrameAdapter(lambda: True)
        emitted = []

        async def capture(frame, direction):
            emitted.append((frame, direction))

        adapter.push_frame = capture
        timestamp = "2026-12-27T00:00:00+00:00"
        interim_one = InterimTranscriptionFrame("I have", "caller", timestamp)
        interim_two = InterimTranscriptionFrame("I have an appointment", "caller", timestamp)
        final = TranscriptionFrame(
            "I have an appointment",
            "caller",
            timestamp,
            finalized=True,
        )

        await adapter.process_frame(interim_one, FrameDirection.DOWNSTREAM)
        await adapter.process_frame(interim_two, FrameDirection.DOWNSTREAM)
        await adapter.process_frame(final, FrameDirection.DOWNSTREAM)

        frames = [frame for frame, _direction in emitted]
        self.assertEqual(
            [type(frame) for frame in frames],
            [
                ProposedUserStartedSpeakingFrame,
                InterimTranscriptionFrame,
                InterimTranscriptionFrame,
                TranscriptionFrame,
                ProposedUserStoppedSpeakingFrame,
            ],
        )
        self.assertTrue(all(direction == FrameDirection.DOWNSTREAM for _frame, direction in emitted))
        self.assertFalse(adapter._turn_open)

    async def test_final_transcript_without_interim_still_forms_a_complete_turn(self):
        adapter = GeminiFallbackTurnFrameAdapter(lambda: True)
        emitted = []

        async def capture(frame, direction):
            emitted.append(frame)

        adapter.push_frame = capture
        final = TranscriptionFrame(
            "My name is Alex",
            "caller",
            "2026-12-27T00:00:00+00:00",
            finalized=True,
        )

        await adapter.process_frame(final, FrameDirection.DOWNSTREAM)

        self.assertEqual(
            [type(frame) for frame in emitted],
            [
                ProposedUserStartedSpeakingFrame,
                TranscriptionFrame,
                ProposedUserStoppedSpeakingFrame,
            ],
        )

    async def test_cartesia_frames_pass_through_without_synthetic_boundaries(self):
        adapter = GeminiFallbackTurnFrameAdapter(lambda: False)
        emitted = []

        async def capture(frame, direction):
            emitted.append(frame)

        adapter.push_frame = capture
        final = TranscriptionFrame(
            "I need an appointment",
            "caller",
            "2026-12-27T00:00:00+00:00",
            finalized=True,
        )

        await adapter.process_frame(final, FrameDirection.DOWNSTREAM)

        self.assertEqual(emitted, [final])


if __name__ == "__main__":
    unittest.main()
