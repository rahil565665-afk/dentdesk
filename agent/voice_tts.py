"""Gemini voice-output resilience: batch short replies and retry brief provider throttles."""

from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import re
import threading
import time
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


GEMINI_TTS_SENTENCE_BATCH_MAX_DELAY_SECONDS = 0.06
GEMINI_TTS_DEFAULT_COOLDOWN_SECONDS = 30
GEMINI_TTS_DAILY_QUOTA_COOLDOWN_SECONDS = 21_600

# A Vercel instance can serve several concurrent firm sessions. Share quota
# cooldowns by a one-way API-key fingerprint so one 429 stops every session
# on this worker from repeatedly sending requests that are already over quota.
_TTS_QUOTA_LOCK = threading.Lock()
_TTS_QUOTA_COOLDOWNS: dict[str, tuple[float, str]] = {}


def is_retryable_gemini_tts_rate_limit(error: Any) -> bool:
    """Identify Google quota/throttle errors without exposing their payload."""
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
            "requests per minute",
            "requests per day",
            "per_day",
            "per_minute",
        )
    )


def gemini_tts_cooldown_seconds(error: Any) -> int:
    """Choose a bounded shared cooldown from Google's retry/quota response."""
    message = str(error or "").casefold()
    daily_limit = any(marker in message for marker in (
        "per_day", "per day", "daily quota", "requests per day",
        "generate_requests_per_model_per_day", "generate_requests_per_day_per_model_per_project",
        "generate requests per day per model per project", "generaterequestsperdaypermodelperproject",
        "requests per model per day", "per_day_per_project",
    ))
    if daily_limit:
        configured = os.getenv("GEMINI_TTS_DAILY_COOLDOWN_SECONDS", "").strip()
        try:
            return max(300, min(int(configured), 86_400)) if configured else GEMINI_TTS_DAILY_QUOTA_COOLDOWN_SECONDS
        except ValueError:
            return GEMINI_TTS_DAILY_QUOTA_COOLDOWN_SECONDS

    # Google/HTTP errors can report Retry-After or retryDelay in seconds.
    patterns = (
        r"retry[-_ ]?after[^0-9]{0,16}(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds|m|min|minutes|h|hours)?",
        r"retrydelay[^0-9]{0,16}(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds|m|min|minutes|h|hours)?",
        r"retry in\s+(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds|m|min|minutes|h|hours)",
    )
    for pattern in patterns:
        match = re.search(pattern, message)
        if not match:
            continue
        value = float(match.group(1))
        unit = (match.group(2) or "s").casefold()
        multiplier = 0.001 if unit == "ms" else 60 if unit in {"m", "min", "minutes"} else 3600 if unit in {"h", "hours"} else 1
        seconds = value * multiplier
        return max(1, min(int(seconds + 0.999), 3_600))
    return GEMINI_TTS_DEFAULT_COOLDOWN_SECONDS


def _cooldown_remaining(key_fingerprint: str, now: float | None = None) -> tuple[int, str] | None:
    current = time.monotonic() if now is None else now
    with _TTS_QUOTA_LOCK:
        entry = _TTS_QUOTA_COOLDOWNS.get(key_fingerprint)
        if entry is None:
            return None
        expires_at, reason = entry
        remaining = expires_at - current
        if remaining <= 0:
            _TTS_QUOTA_COOLDOWNS.pop(key_fingerprint, None)
            return None
        return max(1, int(remaining + 0.999)), reason


def _set_cooldown(key_fingerprint: str, seconds: int, reason: str) -> None:
    with _TTS_QUOTA_LOCK:
        _TTS_QUOTA_COOLDOWNS[key_fingerprint] = (time.monotonic() + seconds, reason)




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
    """Fail fast on Gemini quota errors and suppress futile requests per worker."""

    def __init__(self, *args: Any, **kwargs: Any):
        api_key = kwargs.get("api_key")
        if api_key is None and args:
            api_key = args[0]
        # Never keep or log the provider key in the shared quota registry.
        self._quota_key_fingerprint = hashlib.sha256(str(api_key or "unconfigured").encode()).hexdigest()[:24]
        self._quota_notice_sent = False
        super().__init__(*args, **kwargs)

    async def run_tts(self, text: str, context_id: str) -> AsyncGenerator[Frame, None]:
        cooldown = _cooldown_remaining(self._quota_key_fingerprint)
        if cooldown is not None:
            remaining, reason = cooldown
            if not self._quota_notice_sent:
                self._quota_notice_sent = True
                logging.getLogger("voice.tts").warning(
                    "Gemini TTS request skipped by shared quota cooldown (remaining_seconds=%d reason=%s)",
                    remaining,
                    reason,
                )
                # One recoverable frame activates the browser's local speech path.
                # Later assistant turns during the cooldown produce no more provider
                # requests or duplicate error banners; their LLM text is still retained.
                yield ErrorFrame(error="Gemini TTS rate limited (429); local browser speech is active.")
            return

        audio_emitted = False
        async for frame in super().run_tts(text, context_id):
            if isinstance(frame, TTSAudioRawFrame):
                audio_emitted = True
            if isinstance(frame, ErrorFrame) and is_retryable_gemini_tts_rate_limit(
                getattr(frame, "error", "")
            ):
                cooldown_seconds = gemini_tts_cooldown_seconds(getattr(frame, "error", ""))
                reason = "daily_quota" if cooldown_seconds >= 300 else "rate_limit"
                _set_cooldown(self._quota_key_fingerprint, cooldown_seconds, reason)
                self._quota_notice_sent = True
                logging.getLogger("voice.tts").warning(
                    "Gemini TTS rate limited; provider requests paused (cooldown_seconds=%d audio_already_started=%s)",
                    cooldown_seconds,
                    audio_emitted,
                )
                # Don't let the Google SDK retry internally and then retry again
                # here. A 429 isn't fixed by an immediate duplicate request. Preserve
                # caller-visible LLM text and switch only the audio delivery path.
                yield ErrorFrame(error="Gemini TTS is temporarily rate-limited; local browser speech is active.")
                return
            yield frame


__all__ = [
    "GEMINI_TTS_DEFAULT_COOLDOWN_SECONDS",
    "GEMINI_TTS_DAILY_QUOTA_COOLDOWN_SECONDS",
    "gemini_tts_cooldown_seconds",
    "GEMINI_TTS_SENTENCE_BATCH_MAX_DELAY_SECONDS",
    "GeminiResponseSentenceBatcher",
    "RateLimitRetryGeminiTTSService",
    "is_retryable_gemini_tts_rate_limit",
    "TextAggregationMode",
]
