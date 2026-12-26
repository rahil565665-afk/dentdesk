"""Shared Cal.com availability orchestration used by the live tool and mock calls."""

from __future__ import annotations

import asyncio
from datetime import datetime
from typing import Any
from zoneinfo import ZoneInfo

if __package__:
    from .calcom import CalComError
    from .scheduling import build_availability_window, filter_slots_to_working_hours_detailed
else:
    from calcom import CalComError
    from scheduling import build_availability_window, filter_slots_to_working_hours_detailed


async def get_open_consultation_slots(
    calendar: Any,
    arguments: dict[str, Any],
    *,
    time_zone: str,
    working_hours: dict[str, Any],
    now: datetime,
    timeout_seconds: float = 9.0,
) -> tuple[dict[str, Any], dict[str, int]]:
    """Fetch provider availability, validate its schema, and apply firm schedule rules.

    A provider response containing slot records that cannot be parsed, or whose slots
    are all rejected by the firm's own hours, is an explicit failure—not an empty
    calendar. This prevents the voice assistant from falsely telling callers that
    there are no appointments when our integration cannot reconcile the response.
    """
    start, end = build_availability_window(
        arguments.get("start"),
        arguments.get("end"),
        time_zone=time_zone,
        now=now,
    )
    provider_data = await asyncio.wait_for(
        calendar.available_slots(start, end, time_zone),
        timeout=timeout_seconds,
    )
    if not isinstance(provider_data, dict):
        raise CalComError(
            "Cal.com returned an unsupported availability response",
            code="calendar_invalid_response",
        )
    raw_slots = provider_data

    allowed_slots, metrics = filter_slots_to_working_hours_detailed(
        raw_slots,
        time_zone=time_zone,
        working_hours=working_hours,
        requested_start=start,
        requested_end=end,
        now=now,
    )

    if raw_slots and (
        metrics["invalid_date_bucket_count"] > 0
        or metrics["non_array_bucket_count"] > 0
    ):
        return {
            "ok": False,
            "verified": False,
            "errorCode": "calendar_slot_schema_mismatch",
            "message": "Cal.com returned data that did not match the expected date-keyed range response. Availability could not be verified.",
        }, metrics

    if metrics["provider_slot_count"] > 0 and not allowed_slots:
        if metrics["provider_slot_count"] > metrics["parsed_slot_count"]:
            error_code = "calendar_slot_schema_mismatch"
            message = "Cal.com returned slot records that could not all be reconciled to valid start/end times. Availability could not be verified."
        elif metrics["rejected_working_hours_count"] == metrics["parsed_slot_count"]:
            error_code = "calendar_working_hours_mismatch"
            message = "Cal.com returned available times, but none matched the firm's configured consultation hours. A staff member must verify the schedule."
        elif metrics["rejected_past_count"] == metrics["parsed_slot_count"]:
            error_code = "calendar_stale_slots"
            message = "Cal.com returned only past appointment times. Availability could not be verified; a staff member must confirm the schedule."
        else:
            error_code = "calendar_range_mismatch"
            message = "Cal.com returned appointment times outside the requested date range. Availability could not be verified."
        return {
            "ok": False,
            "verified": False,
            "errorCode": error_code,
            "message": message,
        }, metrics

    zone = ZoneInfo(time_zone)
    slots = [
        {
            "start": slot_start.astimezone(zone).isoformat(),
            "end": slot_end.astimezone(zone).isoformat(),
            "timeZone": time_zone,
        }
        for slot_start, slot_end in allowed_slots[:20]
    ]
    result = {
        "ok": True,
        "verified": True,
        "availability": slots,
        "source": "calcom_live_calendar",
        "bookable": True,
        "timeZone": time_zone,
        "windowStart": start.isoformat(),
        "windowEnd": end.isoformat(),
    }
    return result, metrics
