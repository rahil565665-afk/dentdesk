import asyncio
import unittest

from main import _legal_intake_prompt_context
from pipecat.frames.frames import (
    InterruptionFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    LLMTextFrame,
)
from pipecat.processors.frame_processor import FrameDirection

from voice_tts import (
    GEMINI_TTS_RATE_LIMIT_RETRY_DELAYS_SECONDS,
    GeminiResponseSentenceBatcher,
    is_retryable_gemini_tts_rate_limit,
)


class GeminiVoiceOutputTests(unittest.TestCase):
    def test_only_explicit_throttle_errors_are_retried(self):
        self.assertTrue(is_retryable_gemini_tts_rate_limit("429 RESOURCE_EXHAUSTED"))
        self.assertTrue(is_retryable_gemini_tts_rate_limit("Too many requests"))
        self.assertFalse(is_retryable_gemini_tts_rate_limit("invalid voice name"))
        self.assertFalse(is_retryable_gemini_tts_rate_limit("connection reset"))

    def test_tts_retry_budget_is_bounded(self):
        self.assertEqual(GEMINI_TTS_RATE_LIMIT_RETRY_DELAYS_SECONDS, (0.35, 0.9))

    def test_two_sentence_reply_is_forwarded_as_one_tts_frame(self):
        async def run():
            batcher = GeminiResponseSentenceBatcher()
            output = []

            async def capture(frame, direction=FrameDirection.DOWNSTREAM):
                output.append(frame)

            batcher.push_frame = capture
            await batcher.process_frame(LLMFullResponseStartFrame(), FrameDirection.DOWNSTREAM)
            await batcher.process_frame(LLMTextFrame("Hello there. "), FrameDirection.DOWNSTREAM)
            await batcher.process_frame(LLMTextFrame("I can help with that."), FrameDirection.DOWNSTREAM)
            await batcher.process_frame(LLMFullResponseEndFrame(), FrameDirection.DOWNSTREAM)
            return output

        output = asyncio.run(run())
        spoken = [frame.text for frame in output if isinstance(frame, LLMTextFrame)]
        self.assertEqual(spoken, ["Hello there. I can help with that."])

    def test_one_sentence_reply_is_flushed_without_waiting_for_another(self):
        async def run():
            batcher = GeminiResponseSentenceBatcher()
            output = []

            async def capture(frame, direction=FrameDirection.DOWNSTREAM):
                output.append(frame)

            batcher.push_frame = capture
            await batcher.process_frame(LLMFullResponseStartFrame(), FrameDirection.DOWNSTREAM)
            await batcher.process_frame(LLMTextFrame("What is your name?"), FrameDirection.DOWNSTREAM)
            await batcher.process_frame(LLMFullResponseEndFrame(), FrameDirection.DOWNSTREAM)
            return output

        output = asyncio.run(run())
        spoken = [frame.text for frame in output if isinstance(frame, LLMTextFrame)]
        self.assertEqual(spoken, ["What is your name?"])

    def test_interruption_discards_unsent_sentence_tail(self):
        async def run():
            batcher = GeminiResponseSentenceBatcher()
            output = []

            async def capture(frame, direction=FrameDirection.DOWNSTREAM):
                output.append(frame)

            batcher.push_frame = capture
            await batcher.process_frame(LLMFullResponseStartFrame(), FrameDirection.DOWNSTREAM)
            await batcher.process_frame(LLMTextFrame("I was about to say something"), FrameDirection.DOWNSTREAM)
            await batcher.process_frame(InterruptionFrame(), FrameDirection.DOWNSTREAM)
            return output

        output = asyncio.run(run())
        spoken = [frame.text for frame in output if isinstance(frame, LLMTextFrame)]
        self.assertEqual(spoken, [])


if __name__ == "__main__":
    unittest.main()
