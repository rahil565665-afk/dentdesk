"""Regression tests for Cal.com response parsing and voice availability decisions."""

import asyncio
import unittest
from datetime import datetime, time, timedelta, timezone
from zoneinfo import ZoneInfo

from availability import get_open_consultation_slots
from calcom import CalComError
from scheduling import (
    AvailabilityWindowError,
    build_availability_window,
    filter_slots_to_working_hours_detailed,
    inspect_calcom_slot_response,
)


HOURS = {
    "mon": {"enabled": True, "start": "09:00", "end": "17:00"},
    "tue": {"enabled": True, "start": "09:00", "end": "17:00"},
    "wed": {"enabled": True, "start": "09:00", "end": "17:00"},
    "thu": {"enabled": True, "start": "09:00", "end": "17:00"},
    "fri": {"enabled": True, "start": "09:00", "end": "17:00"},
    "sat": {"enabled": False, "start": "09:00", "end": "17:00"},
    "sun": {"enabled": False, "start": "09:00", "end": "17:00"},
}


class FakeCalCom:
    def __init__(self, payload):
        self.payload = payload
        self.calls = []

    async def available_slots(self, start, end, time_zone):
        self.calls.append((start, end, time_zone))
        if isinstance(self.payload, Exception):
            raise self.payload
        if callable(self.payload):
            return await self.payload(start, end, time_zone)
        return self.payload


class AvailabilityToolTests(unittest.TestCase):
    def setUp(self):
        self.now = datetime(2026, 12, 26, 12, tzinfo=timezone.utc)

    def _slots(self):
        # Cal.com v2 format=range response: date-keyed arrays of start/end objects.
        return {
            "2026-12-28": [
                {
                    "start": "2026-12-28T09:00:00-05:00",
                    "end": "2026-12-28T09:30:00-05:00",
                },
                {
                    "start": "2026-12-28T10:00:00-05:00",
                    "end": "2026-12-28T10:30:00-05:00",
                },
            ]
        }

    def test_live_tool_returns_real_provider_slots_instead_of_false_empty(self):
        calendar = FakeCalCom(self._slots())
        result, metrics = asyncio.run(get_open_consultation_slots(
            calendar,
            {},
            time_zone="America/New_York",
            working_hours=HOURS,
            now=self.now,
        ))
        self.assertTrue(result["ok"])
        self.assertTrue(result["verified"])
        self.assertEqual(len(result["availability"]), 2)
        self.assertEqual(metrics["provider_slot_count"], 2)
        self.assertEqual(metrics["parsed_slot_count"], 2)
        self.assertEqual(metrics["accepted_slot_count"], 2)
        self.assertEqual(calendar.calls[0][2], "America/New_York")

    def test_empty_provider_payload_is_the_only_normal_empty_calendar_result(self):
        calendar = FakeCalCom({})
        result, metrics = asyncio.run(get_open_consultation_slots(
            calendar,
            {},
            time_zone="America/New_York",
            working_hours=HOURS,
            now=self.now,
        ))
        self.assertTrue(result["ok"])
        self.assertEqual(result["availability"], [])
        self.assertEqual(metrics["provider_slot_count"], 0)
        self.assertEqual(metrics["parsed_slot_count"], 0)

    def test_provider_slot_records_without_end_times_are_not_reported_as_no_availability(self):
        calendar = FakeCalCom({
            "2026-12-28": [{"start": "2026-12-28T09:00:00-05:00"}]
        })
        result, metrics = asyncio.run(get_open_consultation_slots(
            calendar,
            {},
            time_zone="America/New_York",
            working_hours=HOURS,
            now=self.now,
        ))
        self.assertFalse(result["ok"])
        self.assertFalse(result["verified"])
        self.assertEqual(result["errorCode"], "calendar_slot_schema_mismatch")
        self.assertEqual(metrics["missing_end_count"], 1)

    def test_provider_openings_outside_firm_hours_are_not_reported_as_no_availability(self):
        calendar = FakeCalCom({
            "2026-12-28": [{
                "start": "2026-12-28T18:00:00-05:00",
                "end": "2026-12-28T18:30:00-05:00",
            }]
        })
        result, metrics = asyncio.run(get_open_consultation_slots(
            calendar,
            {},
            time_zone="America/New_York",
            working_hours=HOURS,
            now=self.now,
        ))
        self.assertFalse(result["ok"])
        self.assertEqual(result["errorCode"], "calendar_working_hours_mismatch")
        self.assertEqual(metrics["rejected_working_hours_count"], 1)

    def test_metrics_identify_the_exact_stage_that_rejected_provider_slots(self):
        rows, metrics = filter_slots_to_working_hours_detailed(
            {
                "2026-12-28": [
                    {"start": "2026-12-28T09:00:00-05:00", "end": "2026-12-28T09:30:00-05:00"},
                    {"start": "2026-12-28T18:00:00-05:00", "end": "2026-12-28T18:30:00-05:00"},
                    {"start": "bad", "end": "bad"},
                    {"start": "2026-12-28T09:00:00-05:00"},
                ]
            },
            time_zone="America/New_York",
            working_hours=HOURS,
            requested_start=self.now,
            requested_end=self.now + timedelta(days=7),
            now=self.now,
        )
        self.assertEqual(len(rows), 1)
        self.assertEqual(metrics["provider_slot_count"], 4)
        self.assertEqual(metrics["parsed_slot_count"], 2)
        self.assertEqual(metrics["missing_end_count"], 1)
        self.assertEqual(metrics["invalid_datetime_count"], 1)
        self.assertEqual(metrics["rejected_working_hours_count"], 1)
        self.assertEqual(metrics["accepted_slot_count"], 1)

    def test_enabled_working_day_count_is_reported_without_logging_business_hours(self):
        metrics = inspect_calcom_slot_response(self._slots())
        self.assertEqual(metrics["date_bucket_count"], 1)
        self.assertEqual(metrics["provider_slot_count"], 2)
        self.assertEqual(metrics["parsed_slot_count"], 2)

    def test_non_date_keyed_provider_payload_is_not_misreported_as_an_empty_calendar(self):
        calendar = FakeCalCom({"slots": []})
        result, metrics = asyncio.run(get_open_consultation_slots(
            calendar,
            {},
            time_zone="America/New_York",
            working_hours=HOURS,
            now=self.now,
        ))
        self.assertFalse(result["ok"])
        self.assertEqual(result["errorCode"], "calendar_slot_schema_mismatch")
        self.assertEqual(metrics["invalid_date_bucket_count"], 1)

    def test_provider_data_entirely_outside_requested_range_is_not_reported_as_empty(self):
        calendar = FakeCalCom({
            "2027-01-05": [{
                "start": "2027-01-05T09:00:00-05:00",
                "end": "2027-01-05T09:30:00-05:00",
            }]
        })
        result, metrics = asyncio.run(get_open_consultation_slots(
            calendar,
            {"start": "2027-01-06", "end": "2027-01-06"},
            time_zone="America/New_York",
            working_hours=HOURS,
            now=self.now,
        ))
        self.assertFalse(result["ok"])
        self.assertEqual(result["errorCode"], "calendar_range_mismatch")
        self.assertEqual(metrics["rejected_range_count"], 1)


    def test_same_local_day_past_boundary_is_clamped_to_now(self):
        start, end = build_availability_window(
            "2026-12-26T00:00:00-05:00",
            None,
            time_zone="America/New_York",
            now=self.now,
        )
        self.assertEqual(start, self.now)
        self.assertEqual(end, self.now + timedelta(days=7))

    def test_previous_local_day_is_not_silently_shifted_to_today(self):
        with self.assertRaises(AvailabilityWindowError) as raised:
            build_availability_window(
                "2026-12-25T23:59:00-05:00",
                None,
                time_zone="America/New_York",
                now=self.now,
            )
        self.assertEqual(raised.exception.code, "availability_start_in_past")

    def test_smoke_next_week_uses_server_default_window_without_model_dates(self):
        calendar = FakeCalCom(self._slots())
        result, _metrics = asyncio.run(get_open_consultation_slots(
            calendar,
            {},
            time_zone="America/New_York",
            working_hours=HOURS,
            now=self.now,
        ))
        self.assertTrue(result["ok"])
        self.assertEqual(calendar.calls[0][0], self.now)
        self.assertEqual(calendar.calls[0][1], self.now + timedelta(days=7))

    def test_repeat_lookup_with_naive_firm_local_bounds_reaches_calcom(self):
        calendar = FakeCalCom(self._slots())
        result, _metrics = asyncio.run(get_open_consultation_slots(
            calendar,
            {"start": "2026-12-28T09:00:00", "end": "2026-12-28T10:00:00"},
            time_zone="America/New_York",
            working_hours=HOURS,
            now=self.now,
        ))
        self.assertTrue(result["ok"])
        self.assertTrue(result["verified"])
        self.assertEqual(
            calendar.calls[0][0],
            datetime(2026, 12, 28, 14, tzinfo=timezone.utc),
        )
        self.assertEqual(
            calendar.calls[0][1],
            datetime(2026, 12, 28, 15, tzinfo=timezone.utc),
        )

    def test_invalid_repeat_lookup_is_classified_before_any_provider_request(self):
        calendar = FakeCalCom(self._slots())
        with self.assertRaises(AvailabilityWindowError) as raised:
            asyncio.run(get_open_consultation_slots(
                calendar,
                {"start": "next Monday at noon"},
                time_zone="America/New_York",
                working_hours=HOURS,
                now=self.now,
            ))
        self.assertEqual(raised.exception.code, "start_format_invalid")
        self.assertEqual(calendar.calls, [])

    def test_tool_timeout_remains_bounded(self):
        async def slow(*_args):
            await asyncio.sleep(0.05)
            return self._slots()

        calendar = FakeCalCom(slow)
        with self.assertRaises(asyncio.TimeoutError):
            asyncio.run(get_open_consultation_slots(
                calendar,
                {},
                time_zone="America/New_York",
                working_hours=HOURS,
                now=self.now,
                timeout_seconds=0.001,
            ))


if __name__ == "__main__":
    unittest.main()
