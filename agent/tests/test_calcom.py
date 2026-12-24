import unittest
from datetime import datetime, timezone
from unittest.mock import patch

from agent.calcom import CalComClient, CalComError


class FakeResponse:
    def __init__(self, status_code, payload):
        self.status_code = status_code
        self._payload = payload

    def json(self):
        return self._payload


class FakeHttpClient:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, traceback):
        return False

    async def request(self, method, url, **kwargs):
        self.calls.append((method, url, kwargs))
        if not self.responses:
            raise AssertionError("Unexpected Cal.com HTTP request")
        return self.responses.pop(0)


def booking_payload(uid="booking_123456"):
    return {
        "status": "success",
        "data": {
            "uid": uid,
            "status": "ACCEPTED",
            "start": "2026-12-28T15:00:00.000Z",
            "end": "2026-12-28T16:00:00.000Z",
            "eventType": {"title": "Initial consultation"},
            "attendees": [{"email": "caller@example.com"}],
            "internalNotes": "This must not be returned",
        },
    }


class CalComClientTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.client = CalComClient(
            api_key="cal_test_secret",
            event_type_id=101,
            event_type_slug=None,
            username=None,
            team_slug=None,
        )

    async def test_availability_uses_range_and_reschedule_exclusion_parameters(self):
        payload = {
            "status": "success",
            "data": {
                "2026-12-28": [
                    {"start": "2026-12-28T15:00:00.000Z", "end": "2026-12-28T16:00:00.000Z"}
                ]
            },
        }
        fake = FakeHttpClient([FakeResponse(200, payload)])
        start = datetime(2026, 12, 28, 15, 0, tzinfo=timezone.utc)
        end = datetime(2026, 12, 29, 0, 0, tzinfo=timezone.utc)

        with patch("agent.calcom.httpx.AsyncClient", return_value=fake):
            result = await self.client.available_slots(
                start,
                end,
                "America/New_York",
                booking_uid_to_reschedule="booking_123456",
            )

        self.assertEqual(result, payload["data"])
        method, url, kwargs = fake.calls[0]
        self.assertEqual(method, "GET")
        self.assertEqual(url, "https://api.cal.com/v2/slots")
        self.assertEqual(kwargs["headers"]["Authorization"], "Bearer cal_test_secret")
        self.assertEqual(kwargs["headers"]["cal-api-version"], "2024-09-04")
        self.assertEqual(kwargs["params"]["eventTypeId"], 101)
        self.assertEqual(kwargs["params"]["format"], "range")
        self.assertEqual(kwargs["params"]["timeZone"], "America/New_York")
        self.assertEqual(kwargs["params"]["bookingUidToReschedule"], "booking_123456")

    async def test_create_booking_sends_event_and_attendee_fields(self):
        fake = FakeHttpClient([FakeResponse(201, booking_payload())])
        start = datetime(2026, 12, 28, 15, 0, tzinfo=timezone.utc)

        with patch("agent.calcom.httpx.AsyncClient", return_value=fake):
            result = await self.client.create_booking(
                name="Alex Example",
                email="caller@example.com",
                start=start,
                time_zone="America/New_York",
            )

        self.assertEqual(result["uid"], "booking_123456")
        self.assertEqual(result["status"], "ACCEPTED")
        self.assertNotIn("internalNotes", result)
        method, url, kwargs = fake.calls[0]
        self.assertEqual(method, "POST")
        self.assertEqual(url, "https://api.cal.com/v2/bookings")
        self.assertEqual(kwargs["headers"]["cal-api-version"], "2026-02-25")
        self.assertEqual(kwargs["json"]["eventTypeId"], 101)
        self.assertEqual(kwargs["json"]["attendee"]["email"], "caller@example.com")
        self.assertEqual(kwargs["json"]["attendee"]["timeZone"], "America/New_York")

    async def test_reschedule_and_cancel_use_expected_v2_payloads(self):
        fake = FakeHttpClient([
            FakeResponse(200, booking_payload("booking_654321")),
            FakeResponse(200, booking_payload()),
        ])
        start = datetime(2026, 12, 28, 15, 0, tzinfo=timezone.utc)

        with patch("agent.calcom.httpx.AsyncClient", return_value=fake):
            rescheduled = await self.client.reschedule_booking(
                "booking_123456",
                email="caller@example.com",
                new_start=start,
            )
            cancelled = await self.client.cancel_booking(
                "booking_123456",
                reason="Caller requested cancellation",
            )

        self.assertEqual(rescheduled["uid"], "booking_654321")
        self.assertEqual(cancelled["uid"], "booking_123456")
        _, reschedule_url, reschedule_kwargs = fake.calls[0]
        self.assertEqual(reschedule_url, "https://api.cal.com/v2/bookings/booking_123456/reschedule")
        self.assertEqual(reschedule_kwargs["json"]["rescheduledBy"], "caller@example.com")
        self.assertIn("reschedulingReason", reschedule_kwargs["json"])
        _, cancel_url, cancel_kwargs = fake.calls[1]
        self.assertEqual(cancel_url, "https://api.cal.com/v2/bookings/booking_123456/cancel")
        self.assertEqual(cancel_kwargs["json"]["cancellationReason"], "Caller requested cancellation")

    async def test_existing_booking_requires_matching_attendee_and_active_status(self):
        mismatched = {
            "status": "success",
            "data": {
                "uid": "booking_123456",
                "status": "accepted",
                "attendees": [{"email": "another@example.com"}],
            },
        }
        fake = FakeHttpClient([FakeResponse(200, mismatched)])

        with patch("agent.calcom.httpx.AsyncClient", return_value=fake):
            with self.assertRaisesRegex(CalComError, "Attendee identity does not match"):
                await self.client.require_attendee_identity("booking_123456", "caller@example.com")

    async def test_active_calcom_statuses_are_accepted_case_insensitively(self):
        for status in ("accepted", "ACCEPTED", "pending", "awaiting_host"):
            payload = {
                "status": "success",
                "data": {
                    "uid": "booking_123456",
                    "status": status,
                    "attendees": [{"email": "caller@example.com"}],
                },
            }
            fake = FakeHttpClient([FakeResponse(200, payload)])
            with patch("agent.calcom.httpx.AsyncClient", return_value=fake):
                await self.client.require_attendee_identity("booking_123456", "caller@example.com")

    async def test_conflict_response_is_reported_as_slot_unavailable(self):
        fake = FakeHttpClient([FakeResponse(409, {"status": "error"})])
        with patch("agent.calcom.httpx.AsyncClient", return_value=fake):
            with self.assertRaisesRegex(CalComError, "slot is no longer available"):
                await self.client.available_slots(
                    datetime(2026, 12, 28, 15, 0, tzinfo=timezone.utc),
                    datetime(2026, 12, 28, 16, 0, tzinfo=timezone.utc),
                    "America/New_York",
                )


if __name__ == "__main__":
    unittest.main()
