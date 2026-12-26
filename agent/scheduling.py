"""Deterministic filtering and matching for firm-approved consultation hours."""

from __future__ import annotations

import re
from datetime import datetime, time, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

_DAY_KEYS = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")


class AvailabilityWindowError(ValueError):
    """Safe, stable classification for invalid caller-supplied calendar ranges."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def _parse_clock(value: Any) -> time | None:
    if not isinstance(value, str) or not re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d", value):
        return None
    try:
        return time.fromisoformat(value)
    except ValueError:
        return None


def parse_slot_datetime(value: Any) -> datetime | None:
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        return None
    return parsed.astimezone(timezone.utc)


def slot_within_working_hours(
    start: datetime,
    end: datetime,
    time_zone: str,
    working_hours: dict[str, Any],
) -> bool:
    """Return true only when the whole slot fits the configured local-day window."""
    if start.tzinfo is None or end.tzinfo is None or end <= start:
        return False
    try:
        zone = ZoneInfo(time_zone)
    except (ZoneInfoNotFoundError, ValueError):
        return False

    local_start = start.astimezone(zone)
    local_end = end.astimezone(zone)
    # The current weekly-hours schema intentionally does not support overnight slots.
    if local_start.date() != local_end.date():
        return False

    day_config = working_hours.get(_DAY_KEYS[local_start.weekday()]) if isinstance(working_hours, dict) else None
    if not isinstance(day_config, dict) or day_config.get("enabled") is not True:
        return False

    opening = _parse_clock(day_config.get("start"))
    closing = _parse_clock(day_config.get("end"))
    if opening is None or closing is None or closing <= opening:
        return False
    return local_start.time().replace(tzinfo=None) >= opening and local_end.time().replace(tzinfo=None) <= closing


def extract_slot_ranges(raw_slots: Any) -> list[tuple[datetime, datetime]]:
    """Parse Cal.com format=range output; ignore malformed or incomplete entries."""
    if not isinstance(raw_slots, dict):
        return []
    parsed: list[tuple[datetime, datetime]] = []
    for day_slots in raw_slots.values():
        if not isinstance(day_slots, list):
            continue
        for item in day_slots:
            if not isinstance(item, dict):
                continue
            start = parse_slot_datetime(item.get("start"))
            end = parse_slot_datetime(item.get("end"))
            if start is None or end is None or end <= start:
                continue
            parsed.append((start, end))
    return parsed

def build_availability_window(
    start_value: Any,
    end_value: Any,
    *,
    time_zone: str,
    now: datetime,
    default_days: int = 7,
    max_days: int = 14,
) -> tuple[datetime, datetime]:
    """Resolve an optional caller date range to a bounded, timezone-aware UTC window.

    With no dates, the tool checks the next seven local calendar days. A date-only
    end is inclusive of that local day; a date-only start on today begins now.
    """
    if now.tzinfo is None or now.utcoffset() is None:
        raise AvailabilityWindowError("availability_reference_time_invalid", "The availability reference time must include a timezone")
    if default_days < 1 or max_days < default_days:
        raise AvailabilityWindowError("availability_configuration_invalid", "The availability window configuration is invalid")
    try:
        zone = ZoneInfo(time_zone)
    except (ZoneInfoNotFoundError, ValueError):
        raise AvailabilityWindowError("calendar_timezone_invalid", "Configured business timezone is not a valid IANA timezone") from None

    now_utc = now.astimezone(timezone.utc)
    local_now = now.astimezone(zone)

    def parse_bound(value: Any, label: str, *, inclusive_date_end: bool = False) -> datetime | None:
        if value is None or (isinstance(value, str) and not value.strip()):
            return None
        if not isinstance(value, str):
            raise AvailabilityWindowError(f"{label}_type_invalid", f"{label} must be an ISO-8601 date or datetime")
        raw = value.strip()
        if re.fullmatch(r"\d{4}-\d{2}-\d{2}", raw):
            try:
                parsed_date = datetime.fromisoformat(raw).date()
            except ValueError:
                raise AvailabilityWindowError(f"{label}_date_invalid", f"{label} must be a valid calendar date") from None
            parsed = datetime.combine(parsed_date, time.min, tzinfo=zone)
            if inclusive_date_end:
                parsed += timedelta(days=1)
            elif parsed_date == local_now.date():
                parsed = local_now
            return parsed.astimezone(timezone.utc)
        try:
            parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        except ValueError:
            raise AvailabilityWindowError(f"{label}_format_invalid", f"{label} must be an ISO-8601 date or datetime") from None
        # Gemini may repeat a firm-local time without an explicit UTC offset.
        # The tenant's configured IANA timezone is authoritative in that case.
        if parsed.tzinfo is None or parsed.utcoffset() is None:
            parsed = parsed.replace(tzinfo=zone)
        return parsed.astimezone(timezone.utc)

    start = parse_bound(start_value, "start") or now_utc
    # A model may express today's broad availability window as local midnight
    # instead of the date-only form. Clamp only same-local-day starts to now;
    # never silently turn an explicitly earlier date into a future search.
    if start < now_utc and start.astimezone(zone).date() == local_now.date():
        start = now_utc
    end = parse_bound(end_value, "end", inclusive_date_end=True)
    if end is None:
        end = start.astimezone(zone) + timedelta(days=default_days)
        end = end.astimezone(timezone.utc)

    if start < now_utc:
        raise AvailabilityWindowError("availability_start_in_past", "Requested availability range must start now or in the future")
    if end <= start or end - start > timedelta(days=max_days):
        raise AvailabilityWindowError("availability_range_invalid", f"Requested availability range must be positive and no longer than {max_days} days")
    return start, end


def inspect_calcom_slot_response(raw_slots: Any) -> dict[str, int]:
    """Return content-free shape metrics for a Cal.com date-keyed slot response."""
    metrics = {
        "date_bucket_count": 0,
        "provider_slot_count": 0,
        "parsed_slot_count": 0,
        "missing_start_count": 0,
        "missing_end_count": 0,
        "invalid_datetime_count": 0,
        "non_object_slot_count": 0,
        "invalid_date_bucket_count": 0,
        "non_array_bucket_count": 0,
    }
    if not isinstance(raw_slots, dict):
        return metrics

    metrics["date_bucket_count"] = len(raw_slots)
    for day_key, day_slots in raw_slots.items():
        try:
            datetime.strptime(day_key, "%Y-%m-%d")
        except (TypeError, ValueError):
            metrics["invalid_date_bucket_count"] += 1
        if not isinstance(day_slots, list):
            metrics["non_array_bucket_count"] += 1
            continue
        for item in day_slots:
            metrics["provider_slot_count"] += 1
            if not isinstance(item, dict):
                metrics["non_object_slot_count"] += 1
                continue
            start_value = item.get("start")
            end_value = item.get("end")
            if not isinstance(start_value, str) or not start_value.strip():
                metrics["missing_start_count"] += 1
                continue
            if not isinstance(end_value, str) or not end_value.strip():
                metrics["missing_end_count"] += 1
                continue
            start = parse_slot_datetime(start_value)
            end = parse_slot_datetime(end_value)
            if start is None or end is None or end <= start:
                metrics["invalid_datetime_count"] += 1
                continue
            metrics["parsed_slot_count"] += 1
    return metrics

def filter_slots_to_working_hours_detailed(
    raw_slots: Any,
    *,
    time_zone: str,
    working_hours: dict[str, Any],
    requested_start: datetime,
    requested_end: datetime,
    now: datetime,
) -> tuple[list[tuple[datetime, datetime]], dict[str, int]]:
    """Filter provider slots and count every rejection reason without logging caller data."""
    shape = inspect_calcom_slot_response(raw_slots)
    metrics = {
        **shape,
        "rejected_past_count": 0,
        "rejected_range_count": 0,
        "rejected_working_hours_count": 0,
        "accepted_slot_count": 0,
        "enabled_working_days": sum(
            1
            for day in _DAY_KEYS
            if isinstance(working_hours, dict)
            and isinstance(working_hours.get(day), dict)
            and working_hours[day].get("enabled") is True
        ),
    }
    if (
        requested_start.tzinfo is None
        or requested_end.tzinfo is None
        or now.tzinfo is None
        or requested_end <= requested_start
    ):
        return [], metrics

    start_utc = requested_start.astimezone(timezone.utc)
    end_utc = requested_end.astimezone(timezone.utc)
    now_utc = now.astimezone(timezone.utc)
    accepted: list[tuple[datetime, datetime]] = []
    for start, end in extract_slot_ranges(raw_slots):
        if start < now_utc:
            metrics["rejected_past_count"] += 1
        elif start < start_utc or end > end_utc:
            metrics["rejected_range_count"] += 1
        elif not slot_within_working_hours(start, end, time_zone, working_hours):
            metrics["rejected_working_hours_count"] += 1
        else:
            accepted.append((start, end))

    accepted.sort(key=lambda slot: slot[0])
    metrics["accepted_slot_count"] = len(accepted)
    return accepted, metrics

def filter_slots_to_working_hours(
    raw_slots: Any,
    *,
    time_zone: str,
    working_hours: dict[str, Any],
    requested_start: datetime,
    requested_end: datetime,
    now: datetime,
) -> list[tuple[datetime, datetime]]:
    """Filter real provider slots by future/range checks and the firm's local hours."""
    if requested_start.tzinfo is None or requested_end.tzinfo is None or now.tzinfo is None:
        return []
    start_utc = requested_start.astimezone(timezone.utc)
    end_utc = requested_end.astimezone(timezone.utc)
    now_utc = now.astimezone(timezone.utc)
    if end_utc <= start_utc:
        return []
    return sorted(
        (
            (start, end)
            for start, end in extract_slot_ranges(raw_slots)
            if start >= now_utc
            and start >= start_utc
            and end <= end_utc
            and slot_within_working_hours(start, end, time_zone, working_hours)
        ),
        key=lambda slot: slot[0],
    )


def find_exact_available_slot(
    raw_slots: Any,
    *,
    target_start: datetime,
    time_zone: str,
    working_hours: dict[str, Any],
) -> tuple[datetime, datetime] | None:
    """Find an exact start time that Cal.com currently reports as bookable."""
    if target_start.tzinfo is None:
        return None
    target_utc = target_start.astimezone(timezone.utc)
    for start, end in extract_slot_ranges(raw_slots):
        if start == target_utc and slot_within_working_hours(start, end, time_zone, working_hours):
            return start, end
    return None
