"""Content-free diagnostics for voice-provider errors and microphone ingress."""

from __future__ import annotations

import ast
import json
import math
import re
import struct
import time
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Any



def _safe_quota_label(value: Any, *, limit: int = 200) -> str | None:
    """Keep provider quota identifiers while excluding arbitrary error text."""
    if not isinstance(value, (str, int, float)):
        return None
    text = str(value).strip()
    if not text or len(text) > limit or not re.fullmatch(r"[A-Za-z0-9_./:=+ -]+", text):
        return None
    return text


def _parse_retry_delay(value: Any) -> int | None:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return max(0, min(int(value), 86_400))
    if isinstance(value, str):
        text = value.strip()
        if re.fullmatch(r"\d+(?:\.\d+)?", text):
            return max(0, min(int(float(text)), 86_400))
        match = re.search(r"(\d+(?:\.\d+)?)\s*s(?:ec(?:ond)?s?)?", text, re.IGNORECASE)
        if match:
            return max(0, min(int(float(match.group(1))), 86_400))
    return None


def _provider_error_payload(error: Any) -> dict[str, Any] | None:
    """Parse only a structured Google API error envelope; never return its message."""
    candidates: list[Any] = [error, getattr(error, "details", None)]
    response = getattr(error, "response", None)
    for candidate in (getattr(response, "text", None), getattr(response, "content", None)):
        if candidate:
            candidates.append(candidate)
    for candidate in candidates:
        if isinstance(candidate, dict):
            return candidate
        if not isinstance(candidate, (str, bytes, bytearray)):
            continue
        raw = candidate.decode("utf-8", errors="ignore") if isinstance(candidate, (bytes, bytearray)) else candidate
        start = raw.find("{")
        if start < 0:
            continue
        fragment = raw[start:]
        try:
            parsed, _ = json.JSONDecoder().raw_decode(fragment)
            if isinstance(parsed, dict):
                return parsed
        except (ValueError, TypeError):
            pass
        try:
            parsed = ast.literal_eval(fragment)
            if isinstance(parsed, dict):
                return parsed
        except (ValueError, SyntaxError):
            pass
    return None


def extract_google_quota_diagnostics(
    error: Any,
    *,
    model: str | None = None,
) -> dict[str, Any]:
    """Extract exact quota identifiers/dimensions and retry hints from a Google error.

    Google may omit quota details from a response. In that case the result explicitly
    says 'unknown' rather than guessing RPM/RPD or logging the provider's full payload.
    """
    raw_text = str(error or "")
    payload = _provider_error_payload(error)
    envelope = payload.get("error", payload) if isinstance(payload, dict) else {}
    envelope = envelope if isinstance(envelope, dict) else {}
    details = envelope.get("details", [])
    if not isinstance(details, list):
        details = []

    status_value = envelope.get("code", getattr(error, "status_code", None))
    if status_value is None:
        status_value = getattr(error, "code", None)
    try:
        http_status = int(status_value) if status_value is not None else None
    except (TypeError, ValueError):
        http_status = None
    if http_status is None and re.search(r"\b429\b", raw_text):
        http_status = 429

    violations: list[dict[str, Any]] = []
    retry_after: int | None = None
    response = getattr(error, "response", None)
    response_headers = getattr(response, "headers", None) if response is not None else None
    if response_headers is not None:
        try:
            header_value = response_headers.get("Retry-After") or response_headers.get("retry-after")
        except (AttributeError, TypeError):
            header_value = None
        retry_after = _parse_retry_delay(header_value)
        if retry_after is None and isinstance(header_value, str):
            try:
                retry_date = parsedate_to_datetime(header_value)
                if retry_date.tzinfo is None:
                    retry_date = retry_date.replace(tzinfo=timezone.utc)
                retry_after = max(0, min(int((retry_date - datetime.now(timezone.utc)).total_seconds()), 86_400))
            except (TypeError, ValueError, OverflowError):
                pass
    for detail in details:
        if not isinstance(detail, dict):
            continue
        detail_type = str(detail.get("@type", "")).casefold()
        if "quotafailure" in detail_type:
            raw_violations = detail.get("violations", [])
            if isinstance(raw_violations, list):
                violations.extend(item for item in raw_violations if isinstance(item, dict))
        if "retryinfo" in detail_type:
            retry_after = _parse_retry_delay(detail.get("retryDelay")) or retry_after

    quota_metric = quota_id = quota_value = None
    quota_dimensions: dict[str, str] = {}
    if violations:
        violation = violations[0]
        quota_metric = _safe_quota_label(violation.get("quotaMetric"))
        quota_id = _safe_quota_label(violation.get("quotaId"))
        quota_value = _safe_quota_label(violation.get("quotaValue"), limit=32)
        raw_dimensions = violation.get("quotaDimensions")
        if isinstance(raw_dimensions, dict):
            for key in ("model", "location", "region", "endpoint", "tier"):
                value = _safe_quota_label(raw_dimensions.get(key), limit=100)
                if value:
                    quota_dimensions[key] = value

    if retry_after is None:
        match = re.search(r"(?i)retry[-_ ]after\s*[:=]\s*(\d+(?:\.\d+)?)", raw_text)
        if match:
            retry_after = max(0, min(int(float(match.group(1))), 86_400))
        else:
            match = re.search(r"(?i)retry in\s+(\d+(?:\.\d+)?)\s*(?:s|sec|seconds)", raw_text)
            if match:
                retry_after = max(0, min(int(float(match.group(1))), 86_400))

    quota_text = " ".join(
        item for item in (quota_metric or "", quota_id or "", raw_text[:2_000]) if item
    ).casefold()
    quota_compact = re.sub(r"[^a-z0-9]+", "", quota_text)
    if any(term in quota_text for term in ("tokens_per_minute", "token_per_minute", "tpm", "input_tokens", "output_tokens")) or any(
        term in quota_compact for term in ("tokensperminute", "inputtokensperminute", "outputtokensperminute")
    ):
        quota_dimension = "tokens_per_minute"
    elif any(term in quota_text for term in ("requests_per_day", "request_per_day", "per_day", "rpd", "daily quota", "daily limit")) or any(
        term in quota_compact for term in ("requestsperday", "requestperday", "perday")
    ):
        quota_dimension = "requests_per_day"
    elif any(term in quota_text for term in ("requests_per_minute", "request_per_minute", "per_minute", "rpm")) or any(
        term in quota_compact for term in ("requestsperminute", "requestperminute", "perminute")
    ):
        quota_dimension = "requests_per_minute"
    elif any(term in quota_text for term in ("concurrent", "parallel_sessions", "session_limit")) or any(
        term in quota_compact for term in ("concurrentsessions", "maxconcurrent")
    ):
        quota_dimension = "concurrent_sessions"
    elif any(term in quota_text for term in ("spend", "billing", "cost_limit", "per_10_min", "10-minute")) or any(
        term in quota_compact for term in ("spendlimit", "costlimit", "per10min", "10minute")
    ):
        quota_dimension = "spend_window"
    elif http_status == 429 or "resource_exhausted" in raw_text.casefold():
        quota_dimension = "unknown"
    else:
        quota_dimension = "not_a_quota_error"

    result: dict[str, Any] = {
        "quotaDimension": quota_dimension,
        "quotaMetadataAvailable": bool(violations or retry_after is not None),
    }
    if quota_metric:
        result["quotaMetric"] = quota_metric
    if quota_id:
        result["quotaId"] = quota_id
    if quota_value:
        result["quotaValue"] = quota_value
    if quota_dimensions:
        result["quotaDimensions"] = quota_dimensions
    if retry_after is not None:
        result["retryAfterSeconds"] = retry_after
    if http_status is not None and 100 <= http_status <= 599:
        result["httpStatus"] = http_status
    safe_model = _safe_quota_label(model, limit=100)
    if safe_model:
        result["model"] = safe_model
    return result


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
        "audio_ingress_stalled", "audio_ingress_restored", "provider_quota_exceeded", "provider_usage", "provider_usage",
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
        quota_metadata: dict[str, Any] | None = None,
        usage_metadata: dict[str, Any] | None = None,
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
        if isinstance(quota_metadata, dict):
            dimension = quota_metadata.get("quotaDimension")
            if dimension in {"tokens_per_minute", "requests_per_minute", "requests_per_day", "concurrent_sessions", "spend_window", "unknown", "not_a_quota_error"}:
                event["quotaDimension"] = dimension
            for source_key, target_key, limit in (
                ("quotaMetric", "quotaMetric", 200),
                ("quotaId", "quotaId", 200),
                ("quotaValue", "quotaValue", 32),
                ("model", "model", 100),
            ):
                safe_value = _safe_quota_label(quota_metadata.get(source_key), limit=limit)
                if safe_value:
                    event[target_key] = safe_value
            retry_after = quota_metadata.get("retryAfterSeconds")
            if isinstance(retry_after, (int, float)) and not isinstance(retry_after, bool) and 0 <= retry_after <= 86_400:
                event["retryAfterSeconds"] = int(retry_after)
            http_status = quota_metadata.get("httpStatus")
            if isinstance(http_status, int) and not isinstance(http_status, bool) and 100 <= http_status <= 599:
                event["httpStatus"] = http_status
            dimensions = quota_metadata.get("quotaDimensions")
            if isinstance(dimensions, dict):
                safe_dimensions = {}
                for key in ("model", "location", "region", "endpoint", "tier"):
                    safe_value = _safe_quota_label(dimensions.get(key), limit=100)
                    if safe_value:
                        safe_dimensions[key] = safe_value
                if safe_dimensions:
                    event["quotaDimensions"] = safe_dimensions
        if isinstance(usage_metadata, dict):
            for source_key, target_key in (
                ("prompt_tokens", "inputTokens"),
                ("completion_tokens", "outputTokens"),
                ("total_tokens", "totalTokens"),
                ("input_audio_tokens", "inputAudioTokens"),
                ("output_audio_tokens", "outputAudioTokens"),
            ):
                value = usage_metadata.get(source_key)
                if isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= 2_000_000_000:
                    event[target_key] = value
        self._events.append(event)
        if len(self._events) > self.max_events:
            del self._events[: len(self._events) - self.max_events]
        return event

    def discard(self, event: dict[str, Any]) -> None:
        """Remove one event after it has been durably written."""
        try:
            self._events.remove(event)
        except ValueError:
            pass

    def snapshot(self, *, clear: bool = False) -> list[dict[str, Any]]:
        """Return a detached snapshot; optionally drain it after an immediate durable flush."""
        events = [dict(event) for event in self._events]
        if clear:
            self._events.clear()
        return events


class VoiceAudioIngressMetrics:
    """Count ingress metadata and aggregate PCM levels; never retain raw audio."""

    def __init__(self) -> None:
        self.frame_count = 0
        self.nonempty_frame_count = 0
        self.empty_frame_count = 0
        self.byte_count = 0
        self.sample_rate: int | None = None
        self.channels: int | None = None
        self.last_frame_at: float | None = None
        self.first_frame_at: float | None = None
        # Aggregate PCM signal levels only. Raw audio is never retained.
        self.sample_count = 0
        self.sum_squared_samples = 0
        self.peak_sample = 0

    def record(self, frame: Any, *, now: float | None = None) -> None:
        audio = getattr(frame, "audio", b"")
        if not isinstance(audio, (bytes, bytearray, memoryview)):
            return
        timestamp = time.monotonic() if now is None else now
        self.frame_count += 1
        if len(audio):
            self.nonempty_frame_count += 1
            self.byte_count += len(audio)
            # WebSocket audio is signed 16-bit little-endian PCM. Record
            # aggregate level data so all-zero microphone frames are visible
            # in diagnostics without persisting or logging audio samples.
            complete_sample_bytes = audio[: len(audio) - (len(audio) % 2)]
            for (sample,) in struct.iter_unpack("<h", complete_sample_bytes):
                magnitude = abs(sample)
                self.peak_sample = max(self.peak_sample, magnitude)
                self.sum_squared_samples += sample * sample
                self.sample_count += 1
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

    def snapshot(self, *, now: float | None = None) -> dict[str, int | float | None]:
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
            "pcm_peak_sample": self.peak_sample,
            "pcm_rms": (
                round(math.sqrt(self.sum_squared_samples / self.sample_count), 2)
                if self.sample_count
                else None
            ),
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
