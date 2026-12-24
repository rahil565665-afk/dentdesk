import unittest
from datetime import datetime, timezone

from scheduling import (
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
