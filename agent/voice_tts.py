"""Gemini voice-output resilience: batch short replies and retry brief provider throttles."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import AsyncGenerator
from typing import Any

from pipecat.frames.frames import (
    ErrorFrame,
    Frame,
    InterruptionFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    LLMTextFrame,
    TextType,
    TTSAudioRawFrame,
)
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.services.google.tts import GeminiTTSService
from pipecat.services.tts_service import TextAggregationMode
from pipecat.utils.string import SENTENCE_ENDING_PUNCTUATION
from pipecat.utils.text.simple_text_aggregator import SimpleTextAggregator


GEMINI_TTS_RATE_LIMIT_RETRY_DELAYS_SECONDS = (0.35, 0.9)
GEMINI_TTS_SENTENCE_BATCH_MAX_DELAY_SECONDS = 0.06
GEMINI_TTS_BROWSER_FALLBACK_MAX_CHARS = 8_000


def prepare_gemini_tts_browser_fallback(text: Any) -> str | None:
    """Return bounded, non-empty TTS text for the active browser fallback only."""
    if not isinstance(text, str):
        return None
    prepared = text.strip()[:GEMINI_TTS_BROWSER_FALLBACK_MAX_CHARS].strip()
    return prepared or None


def is_retryable_gemini_tts_rate_limit(error: Any) -> bool:
    """Retry only explicit throttling/quota errors, never arbitrary provider failures."""
    message = str(error or "").casefold()
    return any(
        marker in message
        for marker in (
            "429",
            "resource_exhausted",
            "resource exhausted",
            "rate limit",
            "rate_limit",
            "too many requests",
            "quota exceeded",
        )
    )


class GeminiResponseSentenceBatcher(FrameProcessor):
    """Coalesce pairs of completed assistant sentences before they reach Gemini TTS.

    Pipecat's default sentence mode makes one Gemini request per sentence. This
    processor keeps the assistant's text stream intact for the transcript/LLM
    context, but forwards two adjacent sentences as one LLMTextFrame when the
    second completes inside a short, hard-capped coalescing window. An unpaired
    sentence is flushed when that window expires, not at the end of the full
    LLM response. The timer is cancelled at response boundaries and on caller
    interruption.
    """

    def __init__(
        self,
        *,
        batch_size: int = 2,
        max_batch_delay_seconds: float = GEMINI_TTS_SENTENCE_BATCH_MAX_DELAY_SECONDS,
    ):
        super().__init__()
        self._batch_size = max(1, min(int(batch_size), 4))
        self._max_batch_delay_seconds = max(0.01, min(float(max_batch_delay_seconds), 0.25))
        self._aggregator = self._new_aggregator()
        self._pending_sentences: list[str] = []
        self._source_frame: LLMTextFrame | None = None
        self._pending_flush_task: asyncio.Task[None] | None = None

    @staticmethod
    def _new_aggregator() -> SimpleTextAggregator:
        return SimpleTextAggregator(
            aggregation_type=TextType.SENTENCE,
            language="en-US",
        )

    def _has_sentence_ending_candidate(self) -> bool:
        buffered = self._aggregator.text.text.rstrip()
        # Ignore closing quotes/brackets after terminal punctuation, while
        # avoiding timed flushes for arbitrary mid-word stream fragments.
        closing_chars = ('"', "'", "”", "’", ")", "]", "}")
        while buffered and buffered[-1] in closing_chars:
            buffered = buffered[:-1].rstrip()
        return bool(buffered) and buffered[-1] in SENTENCE_ENDING_PUNCTUATION

    async def _cancel_pending_flush(self) -> None:
        task = self._pending_flush_task
        self._pending_flush_task = None
        if task is None or task is asyncio.current_task():
            return
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass

    def _schedule_pending_flush(self) -> None:
        task = self._pending_flush_task
        if task is not None and not task.done():
            return

        async def flush_after_delay() -> None:
            current = asyncio.current_task()
            try:
                await asyncio.sleep(self._max_batch_delay_seconds)
                if self._has_sentence_ending_candidate():
                    # The aggregator holds terminal punctuation until look-ahead
                    # arrives. At the cap, flush that candidate, but do not flush
                    # a mid-word fragment merely because the timer elapsed.
                    await self._collect_remaining()
                    self._aggregator = self._new_aggregator()
                if self._pending_sentences:
                    await self._emit_pending()
            except asyncio.CancelledError:
                return
            finally:
                if self._pending_flush_task is current:
                    self._pending_flush_task = None

        self._pending_flush_task = asyncio.create_task(flush_after_delay())

    async def _collect_remaining(self) -> None:
        remaining = await self._aggregator.flush()
        if remaining and remaining.text.strip():
            self._pending_sentences.append(remaining.text.strip())

    async def _emit_pending(self) -> None:
        await self._cancel_pending_flush()
        if not self._pending_sentences:
            self._source_frame = None
            return
        combined = " ".join(part.strip() for part in self._pending_sentences if part.strip())
        source = self._source_frame
        self._pending_sentences.clear()
        self._source_frame = None
        if not combined:
            return

        frame = LLMTextFrame(combined)
        if source is not None:
            frame.skip_tts = source.skip_tts
            frame.append_to_context = source.append_to_context
            frame.includes_inter_frame_spaces = True
            if hasattr(source, "text_type"):
                frame.text_type = source.text_type
            if hasattr(source, "context_id"):
                frame.context_id = source.context_id
            if getattr(source, "pts", None) is not None:
                frame.pts = source.pts
        await self.push_frame(frame, FrameDirection.DOWNSTREAM)

    async def _flush_response(self) -> None:
        await self._collect_remaining()
        await self._emit_pending()
        self._aggregator = self._new_aggregator()

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)

        if direction != FrameDirection.DOWNSTREAM:
            await self.push_frame(frame, direction)
            return

        if isinstance(frame, InterruptionFrame):
            # Never speak the buffered tail of an answer the caller interrupted.
            await self._cancel_pending_flush()
            self._pending_sentences.clear()
            self._source_frame = None
            self._aggregator = self._new_aggregator()
            await self.push_frame(frame, direction)
            return

        if isinstance(frame, LLMFullResponseStartFrame):
            await self._flush_response()
            await self.push_frame(frame, direction)
            return

        if isinstance(frame, LLMTextFrame) and frame.skip_tts is not True:
            if self._source_frame is None:
                self._source_frame = frame
            async for sentence in self._aggregator.aggregate(frame.text):
                if sentence.text.strip():
                    self._pending_sentences.append(sentence.text.strip())
                if len(self._pending_sentences) >= self._batch_size:
                    await self._emit_pending()
            if self._pending_sentences or self._has_sentence_ending_candidate():
                # A second completed sentence can join the current batch. If
                # the aggregator still holds only mid-word text, leave it alone;
                # once terminal punctuation arrives, the hard cap applies.
                self._schedule_pending_flush()
            return

        if isinstance(frame, LLMFullResponseEndFrame):
            await self._flush_response()
            await self.push_frame(frame, direction)
            return

        # Preserve ordering if a tool/control frame arrives between text chunks.
        if isinstance(frame, LLMTextFrame) and frame.skip_tts is True:
            await self._flush_response()
            await self.push_frame(frame, direction)
            return
        if self._pending_sentences or self._source_frame is not None:
            await self._flush_response()
        await self.push_frame(frame, direction)


class RateLimitRetryGeminiTTSService(GeminiTTSService):
    """Retry short Gemini TTS throttles before surfacing an error to the browser."""

    async def run_tts(self, text: str, context_id: str) -> AsyncGenerator[Frame, None]:
        delays = GEMINI_TTS_RATE_LIMIT_RETRY_DELAYS_SECONDS
        for attempt in range(len(delays) + 1):
            audio_emitted = False
            retry_error: ErrorFrame | None = None
            async for frame in super().run_tts(text, context_id):
                if isinstance(frame, TTSAudioRawFrame):
                    audio_emitted = True
                if isinstance(frame, ErrorFrame):
                    error_message = str(getattr(frame, "error", "") or "Gemini TTS request failed")
                    if is_retryable_gemini_tts_rate_limit(error_message):
                        retry_error = frame
                        break
                    # Gemini's HTTP TTS errors are ErrorFrames, not websocket
                    # connection callbacks. Emit the registered safe provider
                    # error event so the session diagnostic handler can classify it.
                    await self._call_event_handler("on_connection_error", error_message)
                    yield frame
                    return
                yield frame

            if retry_error is None:
                return
            # Never replay a sentence if a provider emitted any part of its audio.
            if audio_emitted or attempt >= len(delays):
                await self._call_event_handler(
                    "on_connection_error",
                    str(getattr(retry_error, "error", "") or "Gemini TTS rate limit"),
                )
                yield retry_error
                return

            logging.getLogger("voice.tts").warning(
                "Gemini TTS rate limit; retrying before declaring speech unavailable (attempt=%d/%d)",
                attempt + 1,
                len(delays),
            )
            await asyncio.sleep(delays[attempt])


__all__ = [
    "GEMINI_TTS_RATE_LIMIT_RETRY_DELAYS_SECONDS",
    "GEMINI_TTS_SENTENCE_BATCH_MAX_DELAY_SECONDS",
    "GEMINI_TTS_BROWSER_FALLBACK_MAX_CHARS",
    "prepare_gemini_tts_browser_fallback",
    "GeminiResponseSentenceBatcher",
    "RateLimitRetryGeminiTTSService",
    "is_retryable_gemini_tts_rate_limit",
    "TextAggregationMode",
]
