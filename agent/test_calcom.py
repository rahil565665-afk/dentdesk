import asyncio
import unittest
from unittest.mock import patch
from datetime import datetime, timezone

from calcom import CalComClient, CalComError


class CalComAvailabilityTests(unittest.TestCase):
    def setUp(self):
        self.client = CalComClient(
            api_key="test-api-key",
            event_type_id=123,
            event_type_slug=None,
            username=None,
            team_slug=None,
        )

    def test_slots_uses_current_range_contract_and_reschedule_exclusion(self):
        captured = {}

        async def fake_request(method, path, *, version, params=None, json_body=None):
            captured.update({
                "method": method,
                "path": path,
                "version": version,
                "params": params,
                "json_body": json_body,
            })
            return {
                "data": {
                    "2026-06-01": [{
                        "start": "2026-06-01T09:00:00-04:00",
                        "end": "2026-06-01T09:30:00-04:00",
                    }]
                }
            }

        self.client._request = fake_request
        result = asyncio.run(self.client.available_slots(
            datetime(2026, 6, 1, 13, tzinfo=timezone.utc),
            datetime(2026, 6, 1, 18, tzinfo=timezone.utc),
            "America/New_York",
            booking_uid_to_reschedule="booking-123",
        ))

        self.assertEqual(captured["method"], "GET")
        self.assertEqual(captured["path"], "/slots")
        self.assertEqual(captured["version"], "2024-09-04")
        self.assertEqual(captured["params"]["format"], "range")
        self.assertEqual(captured["params"]["timeZone"], "America/New_York")
        self.assertEqual(captured["params"]["bookingUidToReschedule"], "booking-123")
        self.assertIn("2026-06-01", result)
        self.assertNotIn("slots", result)

    def test_calcom_errors_expose_stable_non_sensitive_codes(self):
        error = CalComError("safe message")
        self.assertEqual(error.code, "calendar_provider_error")
        self.assertEqual(str(error), "safe message")

    def test_provider_http_errors_are_classified_without_exposing_response_bodies(self):
        class FakeResponse:
            def __init__(self, status_code):
                self.status_code = status_code

        class FakeAsyncClient:
            def __init__(self, response):
                self.response = response

            async def __aenter__(self):
                return self

            async def __aexit__(self, *_args):
                return False

            async def request(self, *_args, **_kwargs):
                return self.response

        expected = {
            403: "calendar_auth_error",
            404: "calendar_record_not_found",
            409: "calendar_slot_unavailable",
            429: "calendar_rate_limited",
            503: "calendar_http_error",
        }
        for status, code in expected.items():
            with self.subTest(status=status):
                with patch("calcom.httpx.AsyncClient", lambda **_kwargs: FakeAsyncClient(FakeResponse(status))):
                    with self.assertRaises(CalComError) as caught:
                        asyncio.run(self.client._request("GET", "/slots", version="2024-09-04"))
                self.assertEqual(caught.exception.code, code)
                self.assertNotIn("test-api-key", str(caught.exception))

    def test_provider_timeout_has_a_specific_code_and_sanitized_message(self):
        class FakeAsyncClient:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *_args):
                return False

            async def request(self, *_args, **_kwargs):
                import httpx
                raise httpx.ReadTimeout("private provider request details")

        with patch("calcom.httpx.AsyncClient", lambda **_kwargs: FakeAsyncClient()):
            with self.assertRaises(CalComError) as caught:
                asyncio.run(self.client._request("GET", "/slots", version="2024-09-04"))
        self.assertEqual(caught.exception.code, "calendar_timeout")
        self.assertNotIn("private provider request details", str(caught.exception))

    def test_slots_rejects_naive_or_reversed_ranges(self):
        with self.assertRaises(CalComError):
            asyncio.run(self.client.available_slots(
                datetime(2026, 6, 1, 9),
                datetime(2026, 6, 1, 10, tzinfo=timezone.utc),
                "UTC",
            ))
        with self.assertRaises(CalComError):
            asyncio.run(self.client.available_slots(
                datetime(2026, 6, 1, 10, tzinfo=timezone.utc),
                datetime(2026, 6, 1, 9, tzinfo=timezone.utc),
                "UTC",
            ))

    def test_create_booking_uses_v2_payload_and_selector(self):
        captured = {}

        async def fake_request(method, path, *, version, params=None, json_body=None):
            captured.update(method=method, path=path, version=version, params=params, body=json_body)
            return {"data": {
                "uid": "booking-123",
                "status": "accepted",
                "start": "2026-06-01T13:00:00Z",
                "end": "2026-06-01T13:30:00Z",
                "attendees": [{"name": "Client", "email": "client@example.com"}],
            }}

        self.client._request = fake_request
        result = asyncio.run(self.client.create_booking(
            name="Client",
            email="client@example.com",
            start=datetime(2026, 6, 1, 13, tzinfo=timezone.utc),
            time_zone="America/New_York",
            length_in_minutes=45,
        ))
        self.assertEqual(captured["method"], "POST")
        self.assertEqual(captured["path"], "/bookings")
        self.assertEqual(captured["version"], "2026-02-25")
        self.assertEqual(captured["body"]["eventTypeId"], 123)
        self.assertEqual(captured["body"]["attendee"]["email"], "client@example.com")
        self.assertEqual(captured["body"]["lengthInMinutes"], 45)
        self.assertEqual(result["uid"], "booking-123")

    def test_create_booking_includes_optional_e164_callback_number(self):
        captured = {}

        async def fake_request(method, path, *, version, params=None, json_body=None):
            captured.update(method=method, path=path, version=version, body=json_body)
            return {"data": {
                "uid": "booking-phone-123",
                "status": "accepted",
                "start": "2026-06-01T13:00:00Z",
                "end": "2026-06-01T13:30:00Z",
            }}

        self.client._request = fake_request
        asyncio.run(self.client.create_booking(
            name="Client",
            email="client@example.com",
            phone_number="+14155550123",
            start=datetime(2026, 6, 1, 13, tzinfo=timezone.utc),
            time_zone="America/New_York",
            length_in_minutes=30,
        ))
        self.assertEqual(captured["body"]["attendee"]["phoneNumber"], "+14155550123")

    def test_create_booking_rejects_non_international_phone_without_calling_calcom(self):
        async def fail_if_called(*args, **kwargs):
            raise AssertionError("Invalid phone number must be rejected before calling Cal.com")

        self.client._request = fail_if_called
        with self.assertRaises(CalComError) as caught:
            asyncio.run(self.client.create_booking(
                name="Client",
                email="client@example.com",
                phone_number="4155550123",
                start=datetime(2026, 6, 1, 13, tzinfo=timezone.utc),
                time_zone="America/New_York",
            ))
        self.assertEqual(caught.exception.code, "calendar_attendee_phone_invalid")
        self.assertNotIn("4155550123", str(caught.exception))

    def test_http_400_exposes_only_safe_calcom_validation_field_paths(self):
        class FakeResponse:
            status_code = 400

            def json(self):
                return {
                    "message": "private attendee phone +14155550123 failed validation",
                    "data": {
                        "error": {
                            "details": [{
                                "fieldPath": ["attendee", "phoneNumber"],
                                "message": "private value +14155550123 is invalid",
                            }],
                        },
                    },
                }

        class FakeAsyncClient:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *_args):
                return False

            async def request(self, *_args, **_kwargs):
                return FakeResponse()

        with patch("calcom.httpx.AsyncClient", lambda **_kwargs: FakeAsyncClient()):
            with self.assertRaises(CalComError) as caught:
                asyncio.run(self.client._request(
                    "POST", "/bookings", version="2026-02-25",
                    json_body={"attendee": {"phoneNumber": "+14155550123"}},
                ))
        self.assertEqual(caught.exception.code, "calendar_validation_error")
        self.assertIn("attendee.phoneNumber", str(caught.exception))
        self.assertNotIn("+14155550123", str(caught.exception))
        self.assertNotIn("private attendee", str(caught.exception))

    def test_event_type_booking_fields_are_loaded_and_sanitized(self):
        captured = {}

        async def fake_request(method, path, *, version, params=None, json_body=None):
            captured.update(method=method, path=path, version=version)
            return {"data": {
                "bookingFields": [
                    {
                        "slug": "matter_type",
                        "label": "Matter type",
                        "required": True,
                        "hidden": False,
                        "type": "select",
                        "options": [{"value": "family", "label": "Family law"}],
                    },
                    {
                        "slug": "optional_note",
                        "label": "Optional note",
                        "required": False,
                        "hidden": True,
                        "type": "text",
                        "internalSecret": "must-not-escape",
                    },
                    {"slug": "invalid slug", "label": "Do not expose", "required": True},
                ],
            }}

        self.client._request = fake_request
        fields = asyncio.run(self.client.get_booking_fields())

        self.assertEqual(captured, {
            "method": "GET",
            "path": "/event-types/123/booking-fields",
            "version": "2026-06-12",
        })
        self.assertEqual([field["slug"] for field in fields], ["matter_type", "optional_note"])
        self.assertTrue(fields[0]["required"])
        self.assertEqual(fields[0]["options"], [{"value": "family", "label": "Family law"}])
        self.assertNotIn("internalSecret", fields[1])
        self.assertIs(fields[1]["hidden"], True)

    def test_find_existing_booking_uses_exact_attendee_event_and_time_filters(self):
        captured = {}

        async def fake_request(method, path, *, version, params=None, json_body=None):
            captured.update(method=method, path=path, version=version, params=params)
            return {"data": [{
                "uid": "existing-booking-123",
                "status": "accepted",
                "start": "2026-06-01T13:00:00Z",
                "end": "2026-06-01T13:30:00Z",
                "eventTypeId": 123,
                "attendees": [{"email": "client@example.com"}],
            }]}

        self.client._request = fake_request
        existing = asyncio.run(self.client.find_existing_booking(
            attendee_email="CLIENT@example.com",
            start=datetime(2026, 6, 1, 13, tzinfo=timezone.utc),
        ))

        self.assertEqual(captured["method"], "GET")
        self.assertEqual(captured["path"], "/bookings")
        self.assertEqual(captured["version"], "2026-05-01")
        self.assertEqual(captured["params"]["attendeeEmail"], "client@example.com")
        self.assertEqual(captured["params"]["eventTypeId"], 123)
        self.assertEqual(captured["params"]["take"], 100)
        self.assertEqual(captured["params"]["afterStart"], "2026-06-01T12:59:00Z")
        self.assertEqual(captured["params"]["beforeEnd"], "2026-06-02T13:01:00Z")
        self.assertEqual(existing["uid"], "existing-booking-123")

    def test_find_existing_booking_ignores_cancelled_or_different_attendee_records(self):
        async def fake_request(method, path, *, version, params=None, json_body=None):
            return {"data": [
                {
                    "uid": "cancelled-booking-123",
                    "status": "cancelled",
                    "start": "2026-06-01T13:00:00Z",
                    "eventTypeId": 123,
                    "attendees": [{"email": "client@example.com"}],
                },
                {
                    "uid": "other-client-booking",
                    "status": "accepted",
                    "start": "2026-06-01T13:00:00Z",
                    "eventTypeId": 123,
                    "attendees": [{"email": "other@example.com"}],
                },
            ]}

        self.client._request = fake_request
        existing = asyncio.run(self.client.find_existing_booking(
            attendee_email="client@example.com",
            start=datetime(2026, 6, 1, 13, tzinfo=timezone.utc),
        ))
        self.assertIsNone(existing)

    def test_find_existing_booking_rejects_naive_start_before_provider_request(self):
        async def fail_if_called(*args, **kwargs):
            raise AssertionError("Naive datetimes must be rejected before the provider request")

        self.client._request = fail_if_called
        with self.assertRaises(CalComError):
            asyncio.run(self.client.find_existing_booking(
                attendee_email="client@example.com",
                start=datetime(2026, 6, 1, 13),
            ))

    def test_create_booking_includes_custom_field_responses_and_safe_request_fingerprint(self):
        captured = {}

        async def fake_request(method, path, *, version, params=None, json_body=None):
            captured.update(method=method, path=path, version=version, body=json_body)
            return {"data": {
                "uid": "booking-with-fields-123",
                "status": "accepted",
                "start": "2026-06-01T13:00:00Z",
                "end": "2026-06-01T13:30:00Z",
            }}

        self.client._request = fake_request
        result = asyncio.run(self.client.create_booking(
            name="Client",
            email="client@example.com",
            start=datetime(2026, 6, 1, 13, tzinfo=timezone.utc),
            time_zone="America/New_York",
            booking_fields_responses={"matter_type": "family"},
            request_fingerprint="a" * 48,
        ))

        self.assertEqual(result["uid"], "booking-with-fields-123")
        self.assertEqual(captured["body"]["bookingFieldsResponses"], {"matter_type": "family"})
        self.assertEqual(captured["body"]["metadata"], {"counseldeskRequestFingerprint": "a" * 48})

    def test_create_booking_rejects_unsafe_custom_field_values(self):
        async def fail_if_called(*args, **kwargs):
            raise AssertionError("Unsupported booking-field values must be rejected locally")

        self.client._request = fail_if_called
        with self.assertRaises(CalComError) as caught:
            asyncio.run(self.client.create_booking(
                name="Client",
                email="client@example.com",
                start=datetime(2026, 6, 1, 13, tzinfo=timezone.utc),
                time_zone="America/New_York",
                booking_fields_responses={"matter_type": {"unexpected": "value"}},
            ))
        self.assertEqual(caught.exception.code, "calendar_booking_fields_invalid")
        self.assertNotIn("unexpected", str(caught.exception))

    def test_create_booking_rejects_invalid_duration_before_provider_request(self):
        async def fail_if_called(*args, **kwargs):
            raise AssertionError("Invalid duration must be rejected before calling Cal.com")

        self.client._request = fail_if_called
        for value in (0, -1, 1441, True, 1.5):
            with self.subTest(length_in_minutes=value):
                with self.assertRaises(CalComError):
                    asyncio.run(self.client.create_booking(
                        name="Client",
                        email="client@example.com",
                        start=datetime(2026, 6, 1, 13, tzinfo=timezone.utc),
                        time_zone="America/New_York",
                        length_in_minutes=value,
                    ))

    def test_reschedule_uses_normal_v2_endpoint_and_request_body(self):
        captured = {}

        async def fake_request(method, path, *, version, params=None, json_body=None):
            captured.update(method=method, path=path, version=version, params=params, body=json_body)
            return {"data": {
                "uid": "booking-new",
                "status": "accepted",
                "start": "2026-06-02T13:00:00Z",
            }}

        self.client._request = fake_request
        result = asyncio.run(self.client.reschedule_booking(
            "booking-old",
            email="client@example.com",
            new_start=datetime(2026, 6, 2, 13, tzinfo=timezone.utc),
            length_in_minutes=60,
        ))
        self.assertEqual(captured["method"], "POST")
        self.assertEqual(captured["path"], "/bookings/booking-old/reschedule")
        self.assertEqual(captured["version"], "2026-02-25")
        self.assertEqual(captured["body"]["start"], "2026-06-02T13:00:00Z")
        self.assertEqual(captured["body"]["rescheduledBy"], "client@example.com")
        self.assertEqual(captured["body"]["lengthInMinutes"], 60)
        self.assertEqual(result["uid"], "booking-new")

    def test_cancel_uses_normal_v2_endpoint_and_reason(self):
        captured = {}

        async def fake_request(method, path, *, version, params=None, json_body=None):
            captured.update(method=method, path=path, version=version, params=params, body=json_body)
            return {"data": {
                "uid": "booking-123",
                "status": "cancelled",
                "start": "2026-06-01T13:00:00Z",
            }}

        self.client._request = fake_request
        result = asyncio.run(self.client.cancel_booking("booking-123", reason="Client requested cancellation"))
        self.assertEqual(captured["method"], "POST")
        self.assertEqual(captured["path"], "/bookings/booking-123/cancel")
        self.assertEqual(captured["version"], "2026-02-25")
        self.assertEqual(captured["body"]["cancellationReason"], "Client requested cancellation")
        self.assertIs(captured["body"]["cancelSubsequentBookings"], False)
        self.assertEqual(result["status"], "cancelled")

    def test_booking_status_is_case_insensitive_and_accepts_awaiting_host(self):
        for booking_status in ("accepted", "ACCEPTED", "pending", "PENDING", "awaiting_host", "AWAITING_HOST"):
            async def fake_request(method, path, *, version, params=None, json_body=None, current=booking_status):
                return {"data": {
                    "uid": "booking-123",
                    "status": current,
                    "attendees": [{"email": "client@example.com"}],
                }}

            self.client._request = fake_request
            asyncio.run(self.client.require_attendee_identity("booking-123", "client@example.com"))

    def test_get_booking_and_attendee_identity_require_exact_email_match(self):
        captured = []

        async def fake_request(method, path, *, version, params=None, json_body=None):
            captured.append((method, path, version))
            return {"data": {
                "uid": "booking-123",
                "status": "accepted",
                "attendees": [{"email": "client@example.com"}],
            }}

        self.client._request = fake_request
        asyncio.run(self.client.require_attendee_identity("booking-123", "client@example.com"))
        self.assertEqual(captured, [("GET", "/bookings/booking-123", "2026-02-25")])
        with self.assertRaises(CalComError):
            asyncio.run(self.client.require_attendee_identity("booking-123", "other@example.com"))


if __name__ == "__main__":
    unittest.main()
