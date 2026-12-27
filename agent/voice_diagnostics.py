"""Content-free diagnostics for voice-provider errors and microphone ingress."""

from __future__ import annotations

import time
from datetime import datetime, timezone
from typing import Any


def classify_voice_provider_error(error: Any) -> str:
    """Map provider error text to a stable code without returning/logging its payload."""
    value = str(error or "").casefold()
    if any(marker in value for marker in ("401", "403", "unauthorized", "forbidden", "invalid api key", "authentication")):
        return "provider_auth_rejected"
    if any(marker in value for marker in ("429", "rate limit", "too many requests", "quota")):
        return "provider_rate_limited"
    if any(marker in value for marker in ("503", "502", "504", "service unavailable", "overloaded", "temporarily unavailable")):
        return "provider_temporarily_unavailable"
    if any(marker in value for marker in ("timeout", "timed out", "deadline exceeded")):
        return "provider_timeout"
    if any(marker in value for marker in ("handshake", "websocket", "connection reset", "connection closed", "econn", "network")):
        return "provider_network_error"
    if any(marker in value for marker in ("invalid", "unsupported", "bad request", "400")):
        return "provider_invalid_request"
    return "provider_error"


def classify_voice_processor_kind(
    processor: Any,
    *,
    llm_processor: Any,
    stt_switcher: Any,
    tts_switcher: Any,
) -> str:
    """Classify pipeline failures by role, not just vendor name."""
    if processor is None:
        return "other"
    if processor is llm_processor:
        return "llm"
    if processor is stt_switcher and stt_switcher is not None:
        return "stt"
    if processor is tts_switcher and tts_switcher is not None:
        return "tts"
    name = type(processor).__name__.casefold()
    # Check STT before TTS: "stt" ends in "tt" and can otherwise
    # accidentally match the "tts" substring across the class suffix.
    if "stt" in name or "transcrib" in name:
        return "stt"
    if "tts" in name or "synth" in name:
        return "tts"
    if "llm" in name or "language" in name:
        return "llm"
    return "other"


def should_recover_gemini_llm_error(
    processor: Any,
    llm_processor: Any,
    fatal: bool,
) -> bool:
    """Retry generation only for an error raised by the actual conversation LLM."""
    return processor is not None and processor is llm_processor and not fatal


def is_cartesia_error_recoverable_by_fallback(
    provider: str,
    processor_name: str,
    fatal: bool,
    *,
    stt_fallback_available: bool,
    tts_fallback_available: bool,
    processor_kind: str | None = None,
) -> bool:
    """Identify Cartesia processor failures covered by the session's warm Gemini fallback.

    The processor itself may become unusable during failover. That does not mean
    the WebSocket/session is unusable, so the browser must not reconnect the
    entire call when one of these configured fallbacks can take over.
    """
    if provider != "cartesia" or fatal:
        return False
    processor = f"{processor_kind or ''} {processor_name or ''}".casefold()
    if "stt" in processor:
        return bool(stt_fallback_available)
    if "tts" in processor:
        return bool(tts_fallback_available)
    return False



class VoiceDiagnosticJournal:
    """Bounded, content-free session journal suitable for Vercel logs and firm audit storage."""

    _STAGES = {
        "session_initialized", "pipeline_ready", "client_ready",
        "text_input_received", "text_input_queued", "text_input_rejected",
        "llm_context_dispatched", "llm_completion_timeout", "pipeline_error",
        "assistant_response_started", "assistant_response_stopped",
        "function_call_started", "function_call_stopped",
        "calendar_request_rejected", "websocket_disconnected", "session_finished",
        "client_runtime_error", "stt_provider_connected", "stt_provider_disconnected",
        "stt_provider_error", "stt_provider_failover", "tts_provider_connected",
        "tts_provider_disconnected", "tts_provider_error", "tts_provider_failover",
        "audio_ingress_stalled", "audio_ingress_restored",
    }

    def __init__(self, session_id: str, *, max_events: int = 80) -> None:
        self.session_id = session_id
        self.max_events = max(1, min(max_events, 100))
        self._events: list[dict[str, Any]] = []

    def record(
        self,
        stage: str,
        *,
        severity: str = "info",
        code: str | None = None,
        provider: str | None = None,
        processor: str | None = None,
        fatal: bool | None = None,
        duration_ms: int | None = None,
        count: int | None = None,
        char_count: int | None = None,
        mode: str | None = None,
        text_only: bool | None = None,
    ) -> dict[str, Any] | None:
        """Retain only bounded diagnostic metadata; never accept caller text or provider payloads."""
        if stage not in self._STAGES or severity not in {"info", "warning", "error"}:
            return None
        event: dict[str, Any] = {
            "sessionId": self.session_id,
            "at": datetime.now(timezone.utc).isoformat(),
            "stage": stage,
            "severity": severity,
        }
        if code and len(code) <= 64 and code.replace("_", "").isalnum():
            event["code"] = code
        if provider in {"gemini", "cartesia", "calcom", "transport", "unknown"}:
            event["provider"] = provider
        if processor and len(processor) <= 64 and processor.replace("_", "").isalnum():
            event["processor"] = processor
        if fatal is not None:
            event["fatal"] = bool(fatal)
        if duration_ms is not None and 0 <= duration_ms <= 300_000:
            event["durationMs"] = int(duration_ms)
        if count is not None and 0 <= count <= 1_000:
            event["count"] = int(count)
        if char_count is not None and 0 <= char_count <= 20_000:
            event["charCount"] = int(char_count)
        if mode in {"native", "cartesia"}:
            event["mode"] = mode
        if text_only is not None:
            event["textOnly"] = bool(text_only)
        self._events.append(event)
        if len(self._events) > self.max_events:
            del self._events[: len(self._events) - self.max_events]
        return event

    def snapshot(self, *, clear: bool = False) -> list[dict[str, Any]]:
        """Return a detached snapshot; optionally drain it after an immediate durable flush."""
        events = [dict(event) for event in self._events]
        if clear:
            self._events.clear()
        return events


class VoiceAudioIngressMetrics:
    """Count audio ingress metadata only; never retain or inspect PCM samples."""

    def __init__(self) -> None:
        self.frame_count = 0
        self.nonempty_frame_count = 0
        self.empty_frame_count = 0
        self.byte_count = 0
        self.sample_rate: int | None = None
        self.channels: int | None = None
        self.last_frame_at: float | None = None
        self.first_frame_at: float | None = None

    def record(self, frame: Any, *, now: float | None = None) -> None:
        audio = getattr(frame, "audio", b"")
        if not isinstance(audio, (bytes, bytearray, memoryview)):
            return
        timestamp = time.monotonic() if now is None else now
        self.frame_count += 1
        if len(audio):
            self.nonempty_frame_count += 1
            self.byte_count += len(audio)
        else:
            self.empty_frame_count += 1
        sample_rate = getattr(frame, "sample_rate", None)
        channels = getattr(frame, "num_channels", None)
        if isinstance(sample_rate, int) and sample_rate > 0:
            self.sample_rate = sample_rate
        if isinstance(channels, int) and channels > 0:
            self.channels = channels
        if self.first_frame_at is None:
            self.first_frame_at = timestamp
        self.last_frame_at = timestamp

    def snapshot(self, *, now: float | None = None) -> dict[str, int | None]:
        timestamp = time.monotonic() if now is None else now
        last_age_ms = (
            None
            if self.last_frame_at is None
            else max(0, round((timestamp - self.last_frame_at) * 1000))
        )
        return {
            "audio_frame_count": self.frame_count,
            "nonempty_audio_frame_count": self.nonempty_frame_count,
            "empty_audio_frame_count": self.empty_frame_count,
            "audio_byte_count": self.byte_count,
            "audio_sample_rate": self.sample_rate,
            "audio_channels": self.channels,
            "last_audio_age_ms": last_age_ms,
        }


class AudioIngressWatchdog:
    """Detect a stalled browser microphone stream without confusing silence with missing frames."""

    def __init__(
        self,
        *,
        stalled_after_ms: int = 12_000,
        recovered_below_ms: int = 2_000,
        repeat_after_ms: int = 20_000,
    ) -> None:
        self.stalled_after_ms = max(1_000, int(stalled_after_ms))
        self.recovered_below_ms = max(0, min(int(recovered_below_ms), self.stalled_after_ms - 1))
        self.repeat_after_ms = max(1_000, int(repeat_after_ms))
        self._active = False
        self._last_notification_at_ms: int | None = None

    def update(self, audio_age_ms: int | None, *, now_ms: int) -> str | None:
        """Return 'stalled' or 'restored' only when the ingress state changes or needs a retry."""
        if not isinstance(now_ms, int) or isinstance(now_ms, bool) or now_ms < 0:
            raise ValueError("now_ms must be a non-negative integer")
        valid_age = (
            isinstance(audio_age_ms, int)
            and not isinstance(audio_age_ms, bool)
            and audio_age_ms >= 0
        )
        stale = not valid_age or audio_age_ms >= self.stalled_after_ms
        if stale:
            should_notify = (
                not self._active
                or self._last_notification_at_ms is None
                or now_ms - self._last_notification_at_ms >= self.repeat_after_ms
            )
            self._active = True
            if should_notify:
                self._last_notification_at_ms = now_ms
                return "stalled"
            return None

        if self._active and audio_age_ms <= self.recovered_below_ms:
            self._active = False
            self._last_notification_at_ms = None
            return "restored"
        return None
