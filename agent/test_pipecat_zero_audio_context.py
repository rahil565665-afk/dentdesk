"""Regression tests for Pipecat's zero-audio TTS context behavior."""

import asyncio
import unittest
from importlib.metadata import version

from pipecat.frames.frames import AggregatedTextFrame, TTSTextFrame
from pipecat.services.google.gemini_live.llm import GeminiLiveLLMService
from pipecat.utils.context.aggregated_frame_sequencer import AggregatedFrameSequencer


class PipecatZeroAudioContextTests(unittest.TestCase):
    def test_runtime_uses_pipecat_release_with_zero_audio_context_fix(self):
        self.assertEqual(version("pipecat-ai"), "1.19.0")

    def test_gemini4_live_uses_the_current_seeded_context_protocol(self):
        service = GeminiLiveLLMService(
            api_key="unit-test-key",
            settings=GeminiLiveLLMService.Settings(
                model="models/gemini-4-live",
                system_instruction="You are a friendly law-firm receptionist.",
            ),
        )
        self.assertEqual(service._gemini_version, (4, 0))
        self.assertTrue(
            service._uses_gemini_3_protocol,
            "Gemini 4 Live must use the current Live protocol that nudges the initial seeded response.",
        )

    def test_unheard_text_is_not_emitted_into_assistant_context(self):
        async def run():
            sequencer = AggregatedFrameSequencer()
            text = "Please describe what happened during the incident."
            frame = AggregatedTextFrame(text, text_type="sentence")
            await sequencer.register_spoken(
                frame,
                context_id="silent-context",
                tts_text=text,
                append_to_context=True,
            )

            emitted = sequencer.force_complete(
                "silent-context",
                last_word_pts=0,
                emit_remaining=False,
            )
            self.assertFalse(
                any(isinstance(item, TTSTextFrame) for item in emitted),
                "A context with no audio must not emit unspoken words into LLM history.",
            )

        asyncio.run(run())

    def test_partial_audio_context_preserves_remaining_text_for_history(self):
        async def run():
            sequencer = AggregatedFrameSequencer()
            text = "Please describe what happened during the incident."
            frame = AggregatedTextFrame(text, text_type="sentence")
            await sequencer.register_spoken(
                frame,
                context_id="partial-context",
                tts_text=text,
                append_to_context=True,
            )

            emitted = sequencer.force_complete(
                "partial-context",
                last_word_pts=0,
                emit_remaining=True,
            )
            text_frames = [item for item in emitted if isinstance(item, TTSTextFrame)]
            self.assertEqual(len(text_frames), 1)
            self.assertEqual(text_frames[0].text, text)
            self.assertTrue(text_frames[0].append_to_context)

        asyncio.run(run())


if __name__ == "__main__":
    unittest.main()
