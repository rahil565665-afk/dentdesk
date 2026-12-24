import unittest
from datetime import datetime, timezone

from agent.voice_logic import (
    DEFAULT_GEMINI_TEXT_MODEL,
    DEFAULT_GEMINI_STT_MODEL,
    DEFAULT_GEMINI_STT_MODE,
    DEFAULT_GEMINI_TTS_MODEL,
    assert_slot_within_firm_hours,
    slot_rows,
)


class ProviderModelConfigurationTests(unittest.TestCase):
    def test_gemini_voice_uses_live_transcription_and_current_tts_models(self):
        self.assertEqual(DEFAULT_GEMINI_TEXT_MODEL, "gemini-3.8-flash")
        self.assertEqual(DEFAULT_GEMINI_STT_MODEL, "gemini-3.5-transcribe-live")
        self.assertEqual(DEFAULT_GEMINI_STT_MODE, "VERBATIM")
        self.assertEqual(DEFAULT_GEMINI_TTS_MODEL, "gemini-3.8-flash-lite-tts")


class SlotRowsTests(unittest.TestCase):
    def test_normalizes_calcom_date_keyed_range_response(self):
        data = {
            "2026-12-28": [
                {"start": "2026-12-28T09:00:00-05:00", "end": "2026-12-28T10:00:00-05:00"},
                {"start": "2026-12-28T10:00:00-05:00", "end": "2026-12-28T11:00:00-05:00"},
                "unexpected",
            ],
            "2026-12-29": [{"start": "2026-12-29T09:00:00-05:00", "end": "2026-12-29T10:00:00-05:00"}],
        }
        result = slot_rows(data)
        self.assertEqual(len(result), 3)
        self.assertEqual(result[0]["start"], "2026-12-28T09:00:00-05:00")

    def test_accepts_wrapped_slots_response(self):
        result = slot_rows({"slots": {"2026-12-28": [{"start": "x", "end": "y"}]}})
        self.assertEqual(len(result), 1)

    def test_rejects_invalid_availability_response(self):
        with self.assertRaisesRegex(ValueError, "unsupported availability"):
            slot_rows(["not", "an", "object"])


class FirmHoursTests(unittest.TestCase):
    def setUp(self):
        self.hours = {
            "mon": {"enabled": True, "start": "09:00", "end": "17:00"},
            "tue": {"enabled": True, "start": "09:00", "end": "17:00"},
            "wed": {"enabled": True, "start": "09:00", "end": "17:00"},
            "thu": {"enabled": True, "start": "09:00", "end": "17:00"},
            "fri": {"enabled": True, "start": "09:00", "end": "17:00"},
            "sat": {"enabled": False, "start": "09:00", "end": "17:00"},
            "sun": {"enabled": False, "start": "09:00", "end": "17:00"},
        }

    def test_accepts_slot_inside_firm_local_hours(self):
        # 14:00 UTC is 09:00 in New York in December.
        start = datetime(2026, 12, 28, 14, 0, tzinfo=timezone.utc)
        end = datetime(2026, 12, 28, 15, 0, tzinfo=timezone.utc)
        assert_slot_within_firm_hours(self.hours, "America/New_York", start, end)

    def test_rejects_slot_outside_firm_local_hours(self):
        start = datetime(2026, 12, 28, 13, 0, tzinfo=timezone.utc)
        end = datetime(2026, 12, 28, 14, 0, tzinfo=timezone.utc)
        with self.assertRaisesRegex(ValueError, "outside the firm's configured hours"):
            assert_slot_within_firm_hours(self.hours, "America/New_York", start, end)

    def test_rejects_disabled_weekday(self):
        start = datetime(2026, 12, 26, 15, 0, tzinfo=timezone.utc)
        end = datetime(2026, 12, 26, 16, 0, tzinfo=timezone.utc)
        with self.assertRaisesRegex(ValueError, "outside the firm's consultation hours"):
            assert_slot_within_firm_hours(self.hours, "America/New_York", start, end)

    def test_rejects_cross_local_day_slot(self):
        start = datetime(2026, 12, 29, 4, 30, tzinfo=timezone.utc)
        end = datetime(2026, 12, 29, 5, 30, tzinfo=timezone.utc)
        with self.assertRaisesRegex(ValueError, "outside the firm's configured hours"):
            assert_slot_within_firm_hours(self.hours, "America/New_York", start, end)

    def test_rejects_naive_slot_datetimes(self):
        with self.assertRaisesRegex(ValueError, "must include a timezone"):
            assert_slot_within_firm_hours(
                self.hours,
                "America/New_York",
                datetime(2026, 12, 28, 14, 0),
                datetime(2026, 12, 28, 15, 0),
            )


if __name__ == "__main__":
    unittest.main()
