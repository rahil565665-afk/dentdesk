"""Offline text-only mock calls that exercise the live availability tool path.

The caller/model policy is deterministic and deliberately does not call Gemini. The
production availability orchestration, Cal.com response parser, date-window handling,
firm-hours filtering, and error handling are shared with the live Pipecat tool.
No real provider credentials or live calendar changes are used.
"""

from __future__ import annotations

import argparse
import asyncio
import re
from datetime import datetime, time, timedelta, timezone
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


def next_week_range(now: datetime, time_zone: str) -> tuple[str, str]:
    """Resolve 'next week' to the next Monday–Sunday in the firm's timezone."""
    if now.tzinfo is None or now.utcoffset() is None:
        raise ValueError("The mock reference time must be timezone-aware")
    zone = ZoneInfo(time_zone)
    local_today = now.astimezone(zone).date()
    next_monday = local_today + timedelta(days=7 - local_today.weekday())
    next_sunday = next_monday + timedelta(days=6)
    return next_monday.isoformat(), next_sunday.isoformat()


class MockCalCom:
    """Fake provider returning plausible future openings in the documented range shape."""

    def __init__(self):
        self.calls: list[tuple[datetime, datetime, str]] = []

    async def available_slots(self, start: datetime, end: datetime, time_zone: str) -> dict[str, Any]:
        self.calls.append((start, end, time_zone))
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
    """Deterministic text receptionist sharing the production calendar tool path."""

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
        self.calendar = calendar if calendar is not None else MockCalCom()
        self.transcript: list[tuple[str, str]] = []
        self.tool_metrics: list[dict[str, int]] = []
        self.last_requested_range: tuple[str | None, str | None] | None = None

    async def caller_turn(
        self,
        text: str,
        *,
        start: str | None = None,
        end: str | None = None,
    ) -> str:
        self.transcript.append(("caller", text))
        lowered = text.casefold()
        is_recheck = bool(re.search(r"\b(?:re-?check|check again)\b", lowered))
        is_scheduling = bool(re.search(
            r"\b(?:book|booking|schedule|appointment|consultation|slots?|availability|calendar|re-?check|check again)\b",
            lowered,
        ))
        if not is_scheduling:
            answer = "I can help with that. Are you looking to schedule a consultation?"
            self.transcript.append(("assistant", answer))
            return answer

        if start is None and end is None:
            if re.search(r"\bnext week\b", lowered):
                start, end = next_week_range(self.now, self.time_zone)
            elif is_recheck and self.last_requested_range is not None:
                start, end = self.last_requested_range
        self.last_requested_range = (start, end)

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
    """Run the sample booking, next-week and recheck conversation without external keys."""
    now = datetime.now(timezone.utc)
    receptionist = TextOnlyMockReceptionist(now=now)
    await receptionist.caller_turn("I want to book an appointment.")
    await receptionist.caller_turn("What about next week? Are there any slots open on any day?")
    await receptionist.caller_turn("Can you recheck the calendar?")
    return receptionist.render_transcript()


async def run_interactive() -> None:
    """Allow a developer to type caller messages into the deterministic text mock."""
    now = datetime.now(timezone.utc)
    receptionist = TextOnlyMockReceptionist(now=now)
    print("Offline text mock — deterministic scheduling policy; no Gemini or live Cal.com calls.")
    print("Type caller messages. The mock supports booking, next-week availability, and calendar rechecks.")
    print("Enter /quit to finish.\n")
    while True:
        try:
            caller_text = input("CALLER: ").strip()
        except EOFError:
            break
        if caller_text.casefold() in {"/quit", "quit", "exit"}:
            break
        if not caller_text:
            continue
        reply = await receptionist.caller_turn(caller_text)
        print(f"RECEPTIONIST: {reply}")
        for role, message in receptionist.transcript[-3:]:
            if role == "tool_error":
                print(f"TOOL DIAGNOSTIC: {message}")
        print()


def main() -> None:
    parser = argparse.ArgumentParser(description="Offline text-only mock for the legal-intake receptionist.")
    parser.add_argument("--interactive", action="store_true", help="type caller messages instead of replaying the regression script")
    args = parser.parse_args()
    if args.interactive:
        asyncio.run(run_interactive())
    else:
        print(asyncio.run(run_demo()))


if __name__ == "__main__":
    main()
