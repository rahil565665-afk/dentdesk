import unittest
from datetime import datetime, timezone

from scheduling import (
    AvailabilityWindowError,
    build_availability_window,
    filter_slots_to_working_hours,
    find_exact_available_slot,
    slot_within_working_hours,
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


class SchedulingTests(unittest.TestCase):
    def test_unspecified_availability_range_defaults_to_next_seven_firm_local_days(self):
        now = datetime(2026, 12, 26, 15, 30, tzinfo=timezone.utc)
        start, end = build_availability_window(
            None,
            None,
            time_zone="America/New_York",
            now=now,
        )
        self.assertEqual(start, now)
        self.assertEqual(
            end,
            datetime(2027, 1, 2, 15, 30, tzinfo=timezone.utc),
        )

    def test_availability_date_only_end_includes_the_entire_firm_local_day(self):
        now = datetime(2026, 12, 26, 12, tzinfo=timezone.utc)
        start, end = build_availability_window(
            "2026-12-28",
            "2026-12-30",
            time_zone="America/New_York",
            now=now,
        )
        self.assertEqual(start, datetime(2026, 12, 28, 5, tzinfo=timezone.utc))
        self.assertEqual(end, datetime(2026, 12, 31, 5, tzinfo=timezone.utc))

    def test_availability_rejects_past_naive_reversed_and_overlong_ranges(self):
        now = datetime(2026, 12, 26, 12, tzinfo=timezone.utc)
        for start_value, end_value in (
            ("2026-12-25T12:00:00Z", None),
            ("2026-12-29T12:00:00Z", "2026-12-28T12:00:00Z"),
            ("2026-12-27T12:00:00Z", "2027-01-12T12:00:00Z"),
        ):
            with self.subTest(start=start_value, end=end_value):
                with self.assertRaises(ValueError):
                    build_availability_window(
                        start_value,
                        end_value,
                        time_zone="America/New_York",
                        now=now,
                    )


    def test_timezone_naive_repeat_lookup_datetimes_use_the_firms_configured_timezone(self):
        now = datetime(2026, 12, 26, 12, tzinfo=timezone.utc)
        start, end = build_availability_window(
            "2026-12-28T12:00:00",
            "2026-12-28T17:00:00",
            time_zone="America/New_York",
            now=now,
        )
        self.assertEqual(start, datetime(2026, 12, 28, 17, tzinfo=timezone.utc))
        self.assertEqual(end, datetime(2026, 12, 28, 22, tzinfo=timezone.utc))

    def test_invalid_availability_ranges_expose_stable_non_sensitive_reason_codes(self):
        now = datetime(2026, 12, 26, 12, tzinfo=timezone.utc)
        cases = (
            ("2026-13-40", None, "start_date_invalid"),
            ("not-a-date", None, "start_format_invalid"),
            ("2026-12-29T12:00:00Z", "2026-12-28T12:00:00Z", "availability_range_invalid"),
            ("2026-12-25T12:00:00Z", None, "availability_start_in_past"),
        )
        for start_value, end_value, expected_code in cases:
            with self.subTest(expected_code=expected_code):
                with self.assertRaises(AvailabilityWindowError) as raised:
                    build_availability_window(
                        start_value,
                        end_value,
                        time_zone="America/New_York",
                        now=now,
                    )
                self.assertEqual(raised.exception.code, expected_code)

    def test_availability_rejects_an_unknown_business_timezone(self):
        with self.assertRaisesRegex(ValueError, "IANA timezone"):
            build_availability_window(
                None,
                None,
                time_zone="Not/A_Timezone",
                now=datetime(2026, 12, 26, 12, tzinfo=timezone.utc),
            )

    def test_slot_must_fit_firm_local_hours(self):
        # 13:00-14:00 UTC is 09:00-10:00 in New York during daylight time.
        self.assertTrue(slot_within_working_hours(
            datetime(2026, 6, 1, 13, tzinfo=timezone.utc),
            datetime(2026, 6, 1, 14, tzinfo=timezone.utc),
            "America/New_York",
            HOURS,
        ))

    def test_slot_outside_opening_or_closing_is_rejected(self):
        self.assertFalse(slot_within_working_hours(
            datetime(2026, 6, 1, 12, tzinfo=timezone.utc),
            datetime(2026, 6, 1, 13, tzinfo=timezone.utc),
            "America/New_York",
            HOURS,
        ))
        self.assertFalse(slot_within_working_hours(
            datetime(2026, 6, 1, 20, tzinfo=timezone.utc),
            datetime(2026, 6, 1, 21, 30, tzinfo=timezone.utc),
            "America/New_York",
            HOURS,
        ))

    def test_disabled_weekend_and_cross_midnight_slots_are_rejected(self):
        self.assertFalse(slot_within_working_hours(
            datetime(2026, 6, 6, 14, tzinfo=timezone.utc),
            datetime(2026, 6, 6, 15, tzinfo=timezone.utc),
            "America/New_York",
            HOURS,
        ))
        # 23:30 to 00:30 in New York crosses the local calendar day.
        self.assertFalse(slot_within_working_hours(
            datetime(2026, 6, 2, 3, 30, tzinfo=timezone.utc),
            datetime(2026, 6, 2, 4, 30, tzinfo=timezone.utc),
            "America/New_York",
            HOURS,
        ))

    def test_availability_discards_malformed_past_out_of_range_and_out_of_hours_slots(self):
        raw = {
            "2026-06-01": [
                {"start": "2026-06-01T09:00:00-04:00", "end": "2026-06-01T10:00:00-04:00"},
                {"start": "2026-06-01T08:00:00-04:00", "end": "2026-06-01T09:00:00-04:00"},
                {"start": "2026-06-01T11:00:00-04:00"},
                {"start": "not-a-date", "end": "2026-06-01T12:00:00-04:00"},
            ],
        }
        rows = filter_slots_to_working_hours(
            raw,
            time_zone="America/New_York",
            working_hours=HOURS,
            requested_start=datetime(2026, 6, 1, 12, tzinfo=timezone.utc),
            requested_end=datetime(2026, 6, 2, 12, tzinfo=timezone.utc),
            now=datetime(2026, 6, 1, 11, tzinfo=timezone.utc),
        )
        self.assertEqual(rows, [(
            datetime(2026, 6, 1, 13, tzinfo=timezone.utc),
            datetime(2026, 6, 1, 14, tzinfo=timezone.utc),
        )])

    def test_exact_slot_match_uses_utc_instants(self):
        raw = {"2026-06-01": [{
            "start": "2026-06-01T09:00:00-04:00",
            "end": "2026-06-01T10:00:00-04:00",
        }]}
        match = find_exact_available_slot(
            raw,
            target_start=datetime(2026, 6, 1, 13, tzinfo=timezone.utc),
            time_zone="America/New_York",
            working_hours=HOURS,
        )
        self.assertEqual(match, (
            datetime(2026, 6, 1, 13, tzinfo=timezone.utc),
            datetime(2026, 6, 1, 14, tzinfo=timezone.utc),
        ))

    def test_unknown_timezone_and_bad_hours_fail_closed(self):
        start = datetime(2026, 6, 1, 13, tzinfo=timezone.utc)
        end = datetime(2026, 6, 1, 14, tzinfo=timezone.utc)
        self.assertFalse(slot_within_working_hours(start, end, "Not/A_Timezone", HOURS))
        self.assertFalse(slot_within_working_hours(start, end, "America/New_York", {}))


if __name__ == "__main__":
    unittest.main()
