"""Pure scheduling validation used by the voice agent.

This module deliberately has no provider or web-framework dependencies so the
calendar rules can be tested in CI without API keys or network access.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


DEFAULT_GEMINI_TEXT_MODEL = "gemini-3.8-flash"
DEFAULT_GEMINI_STT_MODEL = "gemini-3.5-transcribe-live"
DEFAULT_GEMINI_TTS_MODEL = "gemini-3.8-flash-lite-tts"
DEFAULT_GEMINI_STT_MODE = "VERBATIM"

DAY_KEYS = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")


def slot_rows(provider_data: Any) -> list[dict[str, Any]]:
    """Normalize Cal.com's date-keyed slots or a wrapped {slots: ...} payload."""
    if not isinstance(provider_data, dict):
        raise ValueError("Cal.com returned an unsupported availability response")
    raw_slots = provider_data.get("slots", provider_data)
    if not isinstance(raw_slots, dict):
        raise ValueError("Cal.com returned an unsupported availability response")

    rows: list[dict[str, Any]] = []
    for day_slots in raw_slots.values():
        if not isinstance(day_slots, list):
            continue
        rows.extend(item for item in day_slots if isinstance(item, dict))
    return rows


def assert_slot_within_firm_hours(
    working_hours: Any,
    timezone_name: str,
    slot_start: datetime,
    slot_end: datetime,
) -> None:
    """Require a positive, same-local-day slot wholly within enabled firm hours."""
    try:
        zone = ZoneInfo(timezone_name)
    except ZoneInfoNotFoundError as exc:
        raise ValueError("Configured firm timezone is not a valid IANA timezone") from exc

    if slot_start.tzinfo is None or slot_end.tzinfo is None:
        raise ValueError("Calendar slots must include a timezone")

    local_start = slot_start.astimezone(zone)
    local_end = slot_end.astimezone(zone)
    day_hours = working_hours.get(DAY_KEYS[local_start.weekday()], {}) if isinstance(working_hours, dict) else {}
    if not isinstance(day_hours, dict) or day_hours.get("enabled") is not True:
        raise ValueError("The requested day is outside the firm's consultation hours")

    try:
        opening_time = datetime.strptime(str(day_hours.get("start")), "%H:%M").time()
        closing_time = datetime.strptime(str(day_hours.get("end")), "%H:%M").time()
        opening = datetime.combine(local_start.date(), opening_time, tzinfo=zone)
        closing = datetime.combine(local_start.date(), closing_time, tzinfo=zone)
    except ValueError as exc:
        raise ValueError("The firm's consultation hours are not configured correctly") from exc

    if (
        slot_end <= slot_start
        or local_end.date() != local_start.date()
        or local_start < opening
        or local_end > closing
    ):
        raise ValueError("The requested consultation slot is outside the firm's configured hours")
