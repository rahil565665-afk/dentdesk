"""Tests for bounded coalescing of explicit TTS notices."""

import asyncio
import unittest

from pipecat.frames.frames import TTSSpeakFrame
from voice_tts_batching import TTSMessageBatcher


class TTSMessageBatcherTests(unittest.IsolatedAsyncioTestCase):
    async def test_adjacent_notices_are_combined_into_one_tts_frame(self):
        batches = []

        async def queue_frames(frames):
            batches.append(frames)

        batcher = TTSMessageBatcher(queue_frames, window_seconds=0.02)
        await batcher.enqueue("Please hold.")
        await batcher.enqueue("I am checking the calendar.")
        await asyncio.sleep(0.04)

        self.assertEqual(len(batches), 1)
        self.assertEqual(len(batches[0]), 1)
        self.assertIsInstance(batches[0][0], TTSSpeakFrame)
        self.assertEqual(
            batches[0][0].text,
            "Please hold. I am checking the calendar.",
        )

    async def test_separated_notices_remain_separate_requests(self):
        batches = []

        async def queue_frames(frames):
            batches.append(frames)

        batcher = TTSMessageBatcher(queue_frames, window_seconds=0.01)
        await batcher.enqueue("First notice.")
        await asyncio.sleep(0.03)
        await batcher.enqueue("Second notice.")
        await asyncio.sleep(0.03)

        self.assertEqual(
            [frames[0].text for frames in batches],
            ["First notice.", "Second notice."],
        )

    async def test_flush_is_immediate_and_empty_messages_are_ignored(self):
        batches = []

        async def queue_frames(frames):
            batches.append(frames)

        batcher = TTSMessageBatcher(queue_frames, window_seconds=0.1)
        await batcher.enqueue(" ")
        await batcher.enqueue("Ready.")
        await batcher.flush()

        self.assertEqual(len(batches), 1)
        self.assertEqual(batches[0][0].text, "Ready.")

    async def test_oversized_following_notice_flushes_the_current_batch(self):
        batches = []

        async def queue_frames(frames):
            batches.append(frames)

        batcher = TTSMessageBatcher(queue_frames, window_seconds=0.1, max_chars=256)
        await batcher.enqueue("A" * 180)
        await batcher.enqueue("B" * 180)
        await batcher.flush()

        self.assertEqual(len(batches), 2)
        self.assertEqual(len(batches[0][0].text), 180)
        self.assertEqual(len(batches[1][0].text), 180)


if __name__ == "__main__":
    unittest.main()
