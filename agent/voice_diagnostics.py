"""Content-free diagnostics for voice-provider errors and microphone ingress."""

from __future__ import annotations

import time
from typing import Any


def classify_voice_provider_error(error: Any) -> str:
    """Map provider error text to a stable code without returning/logging its payload."""
    value = str(error or "").casefold()
    if any(marker in value for marker in ("401", "403", "unauthorized", "forbidden", "invalid api key", "authentication")):
        return "provider_auth_rejected"
    if any(marker in value for marker in ("429", "rate limit", "too many requests", "quota")):
        return "provider_rate_limited"
    if any(marker in value for marker in ("timeout", "timed out", "deadline exceeded")):
        return "provider_timeout"
    if any(marker in value for marker in ("handshake", "websocket", "connection reset", "connection closed", "econn", "network")):
        return "provider_network_error"
    if any(marker in value for marker in ("invalid", "unsupported", "bad request", "400")):
        return "provider_invalid_request"
    return "provider_error"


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
