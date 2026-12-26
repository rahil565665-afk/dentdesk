"""Offline text-only mock calls that exercise the live availability tool path.

The mock caller and model decisions are deterministic. The production availability
orchestration, Cal.com response parsing, firm-hours filtering, and error handling are
the same functions used by the live Pipecat tool. No real provider credentials are read.
"""

from __future__ import annotations

import asyncio
import re
from datetime import date, datetime, time, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo

if __package__:
    from .availability import get_open_consultation_slots
    from .calcom import CalComError
else:
    from availability import get_open_consultation_slots
    from calcom import CalComError


DEFAULT_HOURS = {
    "mon": {"enabled": True, "start": "09:00", "end": "17:00"},
    "tue": {"enabled": True, "start": "09:00", "end": "17:00"},
    "wed": {"enabled": True, "start": "09:00", "end": "17:00"},
    "thu": {"enabled": True, "start": "09:00", "end": "17:00"},
    "fri": {"enabled": True, "start": "09:00", "end": "17:00"},
    "sat": {"enabled": False, "start": "09:00", "end": "17:00"},
    "sun": {"enabled": False, "start": "09:00", "end": "17:00"},
}


class MockCalCom:
    """Fake provider returning plausible future openings in the documented range shape."""

    async def available_slots(self, start: datetime, end: datetime, time_zone: str) -> dict[str, Any]:
        zone = ZoneInfo(time_zone)
        first_day = start.astimezone(zone).date()
        last_day = end.astimezone(zone).date()
        slots: dict[str, list[dict[str, str]]] = {}
        day = first_day
        while day <= last_day:
            if day.weekday() < 5:
                local_start = datetime.combine(day, time(10, 0), tzinfo=zone)
                local_end = local_start + timedelta(minutes=30)
                if local_start.astimezone(timezone.utc) >= start and local_end.astimezone(timezone.utc) <= end:
                    slots.setdefault(day.isoformat(), []).append({
                        "start": local_start.isoformat(),
                        "end": local_end.isoformat(),
                    })
            day += timedelta(days=1)
        return slots


def _render_calendar_reply(result: dict[str, Any], time_zone: str) -> str:
    if not result.get("ok"):
        return "I couldn't verify the calendar availability, so I don't want to tell you that no appointments are available. I can have a staff member follow up to schedule a time."
    slots = result.get("availability")
    if not isinstance(slots, list) or not slots:
        return "The calendar currently shows no openings in that date range. I can have a staff member follow up to help find a suitable time."
    zone = ZoneInfo(time_zone)
    choices = []
    for slot in slots[:3]:
        parsed = datetime.fromisoformat(slot["start"]).astimezone(zone)
        choices.append(parsed.strftime("%A, %B %-d at %-I:%M %p"))
    return "I found these available consultation times: " + "; ".join(choices) + ". Would one of those work for you?"


class TextOnlyMockReceptionist:
    """Scripted text call that uses the production availability orchestration."""

    def __init__(
        self,
        *,
        now: datetime,
        time_zone: str = "America/New_York",
        working_hours: dict[str, Any] | None = None,
        calendar: Any | None = None,
    ):
        self.now = now
        self.time_zone = time_zone
        self.working_hours = working_hours or DEFAULT_HOURS
        self.calendar = calendar or MockCalCom()
        self.transcript: list[tuple[str, str]] = []
        self.tool_metrics: list[dict[str, int]] = []

    async def caller_turn(
        self,
        text: str,
        *,
        start: str | None = None,
        end: str | None = None,
    ) -> str:
        self.transcript.append(("caller", text))
        lowered = text.casefold()
        is_scheduling = bool(re.search(
            r"\b(?:book|booking|schedule|appointment|consultation|slots?|availability|calendar|re-?check)\b",
            lowered,
        ))
        if not is_scheduling:
            answer = "I can help with that. Are you looking to schedule a consultation?"
            self.transcript.append(("assistant", answer))
            return answer

        acknowledgement = "Absolutely. I'll check the firm's live calendar."
        self.transcript.append(("assistant", acknowledgement))
        try:
            result, metrics = await get_open_consultation_slots(
                self.calendar,
                {"start": start, "end": end},
                time_zone=self.time_zone,
                working_hours=self.working_hours,
                now=self.now,
            )
            self.tool_metrics.append(metrics)
            if result.get("ok") is not True:
                self.transcript.append(("tool_error", str(result.get("errorCode") or "calendar_unverified")))
            reply = _render_calendar_reply(result, self.time_zone)
        except CalComError as exc:
            self.transcript.append(("tool_error", exc.code))
            reply = "I couldn't verify the calendar availability. I won't guess or tell you that there are no openings. I can arrange for a staff member to contact you about scheduling."
        self.transcript.append(("assistant", reply))
        return reply

    def render_transcript(self) -> str:
        labels = {"caller": "CALLER", "assistant": "RECEPTIONIST", "tool_error": "TOOL DIAGNOSTIC"}
        return "\n".join(f"{labels[role]}: {message}" for role, message in self.transcript)


async def run_demo() -> str:
    """Run the sample appointment + next-week + recheck interaction without external keys."""
    now = datetime.now(timezone.utc)
    receptionist = TextOnlyMockReceptionist(now=now)
    await receptionist.caller_turn("I want to book an appointment.")
    local_today = now.astimezone(ZoneInfo(receptionist.time_zone)).date()
    days_until_sunday = (6 - local_today.weekday()) % 7 or 7
    next_week_start = local_today + timedelta(days=days_until_sunday)
    next_week_end = next_week_start + timedelta(days=6)
    await receptionist.caller_turn(
        "What about next week? Are there any slots open on any day?",
        start=next_week_start.isoformat(),
        end=next_week_end.isoformat(),
    )
    await receptionist.caller_turn(
        "Can you recheck the calendar?",
        start=next_week_start.isoformat(),
        end=next_week_end.isoformat(),
    )
    return receptionist.render_transcript()


if __name__ == "__main__":
    print(asyncio.run(run_demo()))
