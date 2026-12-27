"""Coalesce adjacent server-injected speech notices without buffering normal LLM audio."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from typing import Any

from pipecat.frames.frames import TTSSpeakFrame


QueueFrames = Callable[[list[Any]], Awaitable[Any]]


class TTSMessageBatcher:
    """Merge only near-simultaneous explicit speech frames into one TTS request.

    LLM speech remains streamed by Pipecat's sentence aggregator. This batcher
    is for server-injected prompts/notices only and adds at most 30 ms to their
    first audio while combining back-to-back messages.
    """

    def __init__(
        self,
        queue_frames: QueueFrames,
        *,
        window_seconds: float = 0.03,
        max_chars: int = 6_000,
    ) -> None:
        self._queue_frames = queue_frames
        self._window_seconds = max(0.0, min(float(window_seconds), 0.1))
        self._max_chars = max(256, int(max_chars))
        self._messages: list[str] = []
        self._pending_chars = 0
        self._flush_task: asyncio.Task[None] | None = None

    async def enqueue(self, message: str) -> None:
        text = message.strip() if isinstance(message, str) else ""
        if not text:
            return

        if self._messages and self._pending_chars + len(text) > self._max_chars:
            await self.flush()

        self._messages.append(text)
        self._pending_chars += len(text)
        if self._flush_task is None:
            self._flush_task = asyncio.create_task(self._flush_after_window())

    async def _flush_after_window(self) -> None:
        try:
            await asyncio.sleep(self._window_seconds)
            await self.flush()
        except asyncio.CancelledError:
            return

    async def flush(self) -> None:
        task = self._flush_task
        self._flush_task = None
        if task is not None and task is not asyncio.current_task() and not task.done():
            task.cancel()

        messages = self._messages
        self._messages = []
        self._pending_chars = 0
        if messages:
            await self._queue_frames([TTSSpeakFrame(" ".join(messages))])

    async def close(self) -> None:
        """Flush pending notices when the session is shutting down."""
        await self.flush()
