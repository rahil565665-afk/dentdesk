"""Minimal server-side Cal.com v2 adapter with privacy-safe request diagnostics."""

from __future__ import annotations

import logging
import os
import re
import time
from datetime import datetime, timedelta, timezone
from typing import Any

import httpx


class CalComError(RuntimeError):
    """Sanitized Cal.com failure with a stable, non-sensitive diagnostic code."""

    def __init__(self, message: str, *, code: str = "calendar_provider_error") -> None:
        super().__init__(message)
        self.code = code


class CalComClient:
    BASE_URL = "https://api.cal.com/v2"

    @staticmethod
    def _safe_validation_fields(payload: Any) -> list[str]:
        """Extract allow-listed Cal.com field paths from arbitrarily nested errors."""
        allowed = {
            "attendee", "name", "email", "phoneNumber", "timeZone", "start",
            "eventTypeId", "eventTypeSlug", "username", "teamSlug",
            "lengthInMinutes", "bookingFieldsResponses", "responses", "location",
            "attendeePhoneNumber", "slug", "title", "guests", "metadata",
        }
        found: set[str] = set()

        def visit(value: Any, depth: int = 0) -> None:
            if depth > 12:
                return
            if isinstance(value, list):
                for item in value[:100]:
                    visit(item, depth + 1)
                return
            if not isinstance(value, dict):
                return

            for key in ("path", "field", "fieldPath", "fieldName", "property", "propertyName"):
                raw = value.get(key)
                if isinstance(raw, list):
                    parts = raw
                elif isinstance(raw, str):
                    parts = raw.replace("[", ".").replace("]", "").split(".")
                else:
                    parts = []
                safe_parts = [
                    str(part) for part in parts
                    if isinstance(part, str) and str(part) in allowed
                ]
                if safe_parts:
                    found.add(".".join(safe_parts))

            # Recurse through nested provider errors without inspecting or logging
            # scalar values such as the attendee's name, email, or phone.
            for child in value.values():
                if isinstance(child, (dict, list)):
                    visit(child, depth + 1)

        visit(payload)
        return sorted(found)[:8]

    @staticmethod
    def _safe_booking_fields(payload: Any) -> list[dict[str, Any]]:
        """Return only the minimal question schema needed by the voice agent."""
        if not isinstance(payload, dict):
            return []
        raw_fields = payload.get("bookingFields")
        if not isinstance(raw_fields, list):
            return []

        result: list[dict[str, Any]] = []
        for raw in raw_fields[:40]:
            if not isinstance(raw, dict):
                continue
            slug = raw.get("slug")
            label = raw.get("label")
            if not isinstance(slug, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", slug):
                continue
            if not isinstance(label, str) or not label.strip():
                label = slug.replace("_", " ").replace("-", " ").strip().title()
            field_type = raw.get("type") or raw.get("field") or raw.get("variant")
            item: dict[str, Any] = {
                "slug": slug,
                "label": label.strip()[:160],
                "required": raw.get("required") is True or raw.get("isRequired") is True,
                "hidden": raw.get("hidden") is True,
            }
            if isinstance(field_type, str):
                item["type"] = field_type[:80]
            options = raw.get("options")
            if isinstance(options, list):
                safe_options = []
                for option in options[:30]:
                    if isinstance(option, str):
                        safe_options.append(option[:120])
                    elif isinstance(option, dict):
                        value = option.get("value")
                        option_label = option.get("label")
                        if isinstance(value, (str, int, float, bool)):
                            safe_options.append({
                                "value": value,
                                "label": str(option_label or value)[:120],
                            })
                if safe_options:
                    item["options"] = safe_options
            result.append(item)
        return result

    def __init__(
        self,
        *,
        api_key: str,
        event_type_id: int | None,
        event_type_slug: str | None,
        username: str | None,
        team_slug: str | None,
    ) -> None:
        self._api_key = api_key
        self._event_type_id = event_type_id
        self._event_type_slug = event_type_slug
        self._username = username
        self._team_slug = team_slug

    @classmethod
    def from_environment(
        cls,
        tenant_config: dict[str, Any] | None = None,
        *,
        api_key: str | None = None,
    ) -> "CalComClient":
        config = tenant_config if isinstance(tenant_config, dict) else {}
        local_fallback = os.getenv("LOCAL_DEV_FALLBACK", "").strip().lower() == "true"
        raw_event_id = config.get("event_type_id")
        slug = config.get("event_type_slug")
        username = config.get("username")
        team_slug = config.get("team_slug")
        if local_fallback:
            raw_event_id = raw_event_id or os.getenv("CALCOM_EVENT_TYPE_ID", "").strip()
            slug = slug or os.getenv("CALCOM_EVENT_TYPE_SLUG", "").strip()
            username = username or os.getenv("CALCOM_USERNAME", "").strip()
            team_slug = team_slug or os.getenv("CALCOM_TEAM_SLUG", "").strip()
        raw_event_id = str(raw_event_id).strip() if raw_event_id is not None else ""
        event_type_id: int | None = None
        if raw_event_id:
            try:
                event_type_id = int(raw_event_id)
                if event_type_id < 1:
                    raise ValueError
            except ValueError as exc:
                raise CalComError("Cal.com event type ID must be a positive integer", code="calendar_configuration_invalid") from exc
        slug = str(slug).strip() if slug else None
        username = str(username).strip() if username else None
        team_slug = str(team_slug).strip() if team_slug else None
        if bool(event_type_id) == bool(slug):
            raise CalComError("Configure exactly one Cal.com event type ID or slug in the firm settings", code="calendar_configuration_invalid")
        if slug and bool(username) == bool(team_slug):
            raise CalComError("A slug event type requires exactly one firm username or team slug", code="calendar_configuration_invalid")
        key = (api_key or (os.getenv("CALCOM_API_KEY", "") if local_fallback else "")).strip()
        if not key:
            raise CalComError("Cal.com scheduling is not configured", code="calendar_not_configured")
        return cls(
            api_key=key,
            event_type_id=event_type_id,
            event_type_slug=slug,
            username=username,
            team_slug=team_slug,
        )

    def _event_params(self) -> dict[str, str | int]:
        if self._event_type_id is not None:
            return {"eventTypeId": self._event_type_id}
        assert self._event_type_slug is not None
        params: dict[str, str | int] = {"eventTypeSlug": self._event_type_slug}
        if self._team_slug:
            params["teamSlug"] = self._team_slug
        if self._username:
            params["username"] = self._username
        return params

    async def _request(
        self,
        method: str,
        path: str,
        *,
        version: str,
        params: dict[str, Any] | None = None,
        json_body: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        headers = {
            "Authorization": f"Bearer {self._api_key}",
            "cal-api-version": version,
            "Accept": "application/json",
            "Content-Type": "application/json",
        }
        logger = logging.getLogger("voice.calendar")
        operation = "availability" if path == "/slots" else "calendar_request"
        started = time.perf_counter()
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(12.0), follow_redirects=False) as client:
                response = await client.request(
                    method,
                    f"{self.BASE_URL}{path}",
                    headers=headers,
                    params=params,
                    json=json_body,
                )
        except httpx.TimeoutException:
            logger.warning(
                "Cal.com request timed out (operation=%s elapsed_ms=%d)",
                operation,
                round((time.perf_counter() - started) * 1000),
            )
            raise CalComError(
                "The calendar provider took too long to respond",
                code="calendar_timeout",
            ) from None
        except httpx.RequestError as exc:
            # Exception text may include request metadata; log only its class.
            logger.warning(
                "Cal.com network request failed (operation=%s exception_type=%s elapsed_ms=%d)",
                operation,
                type(exc).__name__,
                round((time.perf_counter() - started) * 1000),
            )
            raise CalComError(
                "Cal.com could not be reached",
                code="calendar_network_error",
            ) from None
        elapsed_ms = round((time.perf_counter() - started) * 1000)
        if response.status_code >= 400:
            if response.status_code == 400:
                try:
                    error_payload = response.json()
                except ValueError:
                    error_payload = None
                fields = self._safe_validation_fields(error_payload)
                top_level_keys = sorted(str(key) for key in error_payload.keys())[:12] if isinstance(error_payload, dict) else []
                logger.warning(
                    "Cal.com request validation rejected (operation=%s fields=%s response_keys=%s elapsed_ms=%d)",
                    operation,
                    ",".join(fields) if fields else "unavailable",
                    ",".join(top_level_keys) if top_level_keys else "unavailable",
                    elapsed_ms,
                )
                message = (
                    "Cal.com requires these additional or corrected booking fields: "
                    + ", ".join(fields)
                    + ". Nothing was booked. Collect the missing details, then confirm the appointment again."
                    if fields and operation == "calendar_request"
                    else "Cal.com rejected the availability request. Recheck the event type configuration."
                    if operation == "availability"
                    else "Cal.com rejected the booking details. Nothing was booked. Do not retry the same details; ask the caller to review them or offer a staff callback."
                )
                raise CalComError(message, code="calendar_validation_error")
            logger.warning(
                "Cal.com returned an HTTP error (operation=%s status=%d elapsed_ms=%d)",
                operation,
                response.status_code,
                elapsed_ms,
            )
            if response.status_code in (401, 403):
                raise CalComError(
                    "Cal.com rejected the configured credentials or access",
                    code="calendar_auth_error",
                )
            if response.status_code == 404:
                raise CalComError(
                    "The requested Cal.com record was not found",
                    code="calendar_record_not_found",
                )
            if response.status_code == 409:
                raise CalComError(
                    "The requested consultation slot is no longer available",
                    code="calendar_slot_unavailable",
                )
            if response.status_code == 429:
                raise CalComError(
                    "Cal.com rate limit reached; try again shortly",
                    code="calendar_rate_limited",
                )
            raise CalComError(
                "Cal.com could not complete the scheduling request",
                code="calendar_http_error",
            )
        try:
            payload = response.json()
        except ValueError:
            logger.warning(
                "Cal.com returned invalid JSON (operation=%s status=%d elapsed_ms=%d)",
                operation,
                response.status_code,
                elapsed_ms,
            )
            raise CalComError(
                "Cal.com returned an invalid response",
                code="calendar_invalid_response",
            ) from None
        if not isinstance(payload, dict) or payload.get("status") == "error":
            logger.warning(
                "Cal.com returned an unsuccessful payload (operation=%s status=%d elapsed_ms=%d)",
                operation,
                response.status_code,
                elapsed_ms,
            )
            raise CalComError(
                "Cal.com returned an unsuccessful response",
                code="calendar_provider_error",
            )
        data = payload.get("data")
        if not isinstance(data, (dict, list)):
            logger.warning(
                "Cal.com response did not contain data (operation=%s status=%d elapsed_ms=%d)",
                operation,
                response.status_code,
                elapsed_ms,
            )
            raise CalComError(
                "Cal.com returned an incomplete response",
                code="calendar_invalid_response",
            )
        logger.info(
            "Cal.com request completed (operation=%s status=%d elapsed_ms=%d)",
            operation,
            response.status_code,
            elapsed_ms,
        )
        return payload

    async def available_slots(
        self,
        start: datetime,
        end: datetime,
        time_zone: str,
        *,
        booking_uid_to_reschedule: str | None = None,
    ) -> Any:
        if start.tzinfo is None or end.tzinfo is None or end <= start:
            raise CalComError("The Cal.com availability range must contain valid timezone-aware dates")
        query: dict[str, Any] = {
            **self._event_params(),
            "start": start.astimezone(timezone.utc).isoformat().replace("+00:00", "Z"),
            "end": end.astimezone(timezone.utc).isoformat().replace("+00:00", "Z"),
            "timeZone": time_zone,
            "format": "range",
        }
        if booking_uid_to_reschedule:
            query["bookingUidToReschedule"] = booking_uid_to_reschedule
        payload = await self._request("GET", "/slots", version="2024-09-04", params=query)
        # Return only Cal.com's availability data; never return request credentials/config.
        return payload["data"]

    async def get_booking_fields(self) -> list[dict[str, Any]]:
        """Read the configured event type's booking questions before requesting approval."""
        if self._event_type_id is None:
            # Slug-only selectors can still book default fields. We avoid guessing
            # at a user/team lookup when Cal.com hasn't supplied an event type ID.
            return []
        payload = await self._request(
            "GET",
            f"/event-types/{self._event_type_id}/booking-fields",
            version="2026-06-12",
        )
        data = payload.get("data")
        if not isinstance(data, dict) or not isinstance(data.get("bookingFields"), list):
            raise CalComError("Cal.com did not return the configured consultation booking fields", code="calendar_event_type_unavailable")
        return self._safe_booking_fields(data)

    async def find_existing_booking(
        self,
        *,
        attendee_email: str,
        start: datetime,
    ) -> dict[str, Any] | None:
        """Find an existing same-attendee, same-slot booking before posting a new one.

        Cal.com does not document an Idempotency-Key for the normal create-booking
        endpoint. A lookup immediately before POST prevents duplicate events when a
        prior POST succeeded but its response was lost with a dropped browser socket.
        """
        if start.tzinfo is None:
            raise CalComError("A timezone-aware start is required to check existing bookings")
        normalized_email = attendee_email.strip().casefold()
        if not normalized_email:
            raise CalComError("A valid attendee email is required to check existing bookings")

        start_utc = start.astimezone(timezone.utc)
        params: dict[str, Any] = {
            "attendeeEmail": normalized_email,
            "afterStart": (start_utc - timedelta(minutes=1)).isoformat().replace("+00:00", "Z"),
            # beforeEnd filters the booking END, so include the full
            # maximum supported 24-hour consultation duration.
            "beforeEnd": (start_utc + timedelta(days=1, minutes=1)).isoformat().replace("+00:00", "Z"),
            "limit": 100,
        }
        if self._event_type_id is not None:
            params["eventTypeId"] = self._event_type_id

        payload = await self._request(
            "GET",
            "/bookings",
            version="2026-05-01",
            params=params,
        )
        records = payload.get("data")
        if not isinstance(records, list):
            raise CalComError("Cal.com returned an invalid booking search result", code="calendar_invalid_response")

        for record in records:
            if not isinstance(record, dict):
                continue
            status = str(record.get("status") or "").casefold()
            if status in {"cancelled", "canceled", "rejected", "declined"}:
                continue

            event_type = record.get("eventType")
            if self._event_type_id is None:
                event_slug = event_type.get("slug") if isinstance(event_type, dict) else None
                if event_slug != self._event_type_slug:
                    continue
                # The slug selector also carries username/team ownership. Where
                # returned, require the matching owner so shared slugs don't collide.
                hosts = record.get("hosts")
                if isinstance(hosts, list) and hosts:
                    host_usernames = {
                        host.get("username")
                        for host in hosts
                        if isinstance(host, dict) and isinstance(host.get("username"), str)
                    }
                    if self._username and self._username not in host_usernames:
                        continue

            attendees = record.get("attendees")
            matches_email = any(
                isinstance(attendee, dict)
                and isinstance(attendee.get("email"), str)
                and attendee["email"].strip().casefold() == normalized_email
                for attendee in attendees
            ) if isinstance(attendees, list) else False
            if not matches_email:
                continue

            raw_start = record.get("start")
            if not isinstance(raw_start, str):
                continue
            try:
                record_start = datetime.fromisoformat(raw_start.replace("Z", "+00:00"))
            except ValueError:
                continue
            if record_start.tzinfo is None or abs((record_start.astimezone(timezone.utc) - start_utc).total_seconds()) > 60:
                continue

            summary = self._booking_summary(record)
            if not isinstance(summary.get("uid"), str):
                continue
            return summary
        return None

    def _booking_body_event(self) -> dict[str, Any]:
        if self._event_type_id is not None:
            return {"eventTypeId": self._event_type_id}
        return {
            "eventTypeSlug": self._event_type_slug,
            **({"teamSlug": self._team_slug} if self._team_slug else {"username": self._username}),
        }

    async def create_booking(
        self,
        *,
        name: str,
        email: str,
        start: datetime,
        time_zone: str,
        length_in_minutes: int | None = None,
        phone_number: str | None = None,
        booking_fields_responses: dict[str, Any] | None = None,
        request_fingerprint: str | None = None,
    ) -> dict[str, Any]:
        if phone_number is not None and not re.fullmatch(r"\+[1-9]\d{7,14}", phone_number.strip()):
            raise CalComError("Callback number must include a valid international country code", code="calendar_attendee_phone_invalid")
        if length_in_minutes is not None and (
            isinstance(length_in_minutes, bool)
            or not isinstance(length_in_minutes, int)
            or length_in_minutes < 1
            or length_in_minutes > 1440
        ):
            raise CalComError("Consultation length must be between 1 and 1440 minutes")
        attendee = {"name": name, "email": email, "timeZone": time_zone, "language": "en"}
        if phone_number:
            attendee["phoneNumber"] = phone_number.strip()
        safe_responses: dict[str, Any] = {}
        if booking_fields_responses is not None:
            if not isinstance(booking_fields_responses, dict) or len(booking_fields_responses) > 40:
                raise CalComError("The consultation booking answers are invalid", code="calendar_booking_fields_invalid")
            for slug, value in booking_fields_responses.items():
                if not isinstance(slug, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", slug):
                    raise CalComError("A consultation booking field identifier is invalid", code="calendar_booking_fields_invalid")
                if isinstance(value, str):
                    safe_value: Any = value.strip()[:2_000]
                elif isinstance(value, bool) or isinstance(value, (int, float)):
                    safe_value = value
                elif isinstance(value, list) and len(value) <= 30 and all(isinstance(item, str) for item in value):
                    safe_value = [item[:120] for item in value]
                else:
                    raise CalComError("A consultation booking answer has an unsupported format", code="calendar_booking_fields_invalid")
                if isinstance(safe_value, str) and not safe_value:
                    raise CalComError("A required consultation booking answer is blank", code="calendar_booking_fields_invalid")
                safe_responses[slug] = safe_value

        body = {
            **self._booking_body_event(),
            "start": start.astimezone(timezone.utc).isoformat().replace("+00:00", "Z"),
            "attendee": attendee,
            **({"lengthInMinutes": length_in_minutes} if length_in_minutes is not None else {}),
            **({"bookingFieldsResponses": safe_responses} if safe_responses else {}),
            **({"metadata": {"counseldeskRequestFingerprint": request_fingerprint[:64]}} if isinstance(request_fingerprint, str) and request_fingerprint else {}),
        }
        payload = await self._request("POST", "/bookings", version="2026-02-25", json_body=body)
        return self._booking_summary(payload["data"])

    async def _get_booking(self, booking_uid: str) -> dict[str, Any]:
        payload = await self._request(
            "GET", f"/bookings/{booking_uid}", version="2026-02-25"
        )
        data = payload["data"]
        if not isinstance(data, dict):
            # Recurring UID resolving to multiple records is ambiguous: fail closed.
            raise CalComError("The Cal.com booking identity is ambiguous")
        return data

    async def require_attendee_identity(self, booking_uid: str, attendee_email: str) -> None:
        booking = await self._get_booking(booking_uid)
        attendees = booking.get("attendees")
        if not isinstance(attendees, list) or not attendees:
            raise CalComError("Cal.com did not provide attendee identity; mutation denied")
        matching = False
        for attendee in attendees:
            if isinstance(attendee, dict) and isinstance(attendee.get("email"), str):
                if attendee["email"].strip().lower() == attendee_email:
                    matching = True
                    break
        if not matching:
            raise CalComError("Attendee identity does not match this consultation; change denied")
        status = str(booking.get("status") or "").strip().lower()
        if status not in {"accepted", "pending", "awaiting_host"}:
            raise CalComError("This booking cannot be changed in its current status")

    async def reschedule_booking(
        self,
        booking_uid: str,
        *,
        email: str,
        new_start: datetime,
        length_in_minutes: int | None = None,
    ) -> dict[str, Any]:
        if length_in_minutes is not None and (
            isinstance(length_in_minutes, bool)
            or not isinstance(length_in_minutes, int)
            or length_in_minutes < 1
            or length_in_minutes > 1440
        ):
            raise CalComError("Consultation length must be between 1 and 1440 minutes")
        body = {
            "start": new_start.astimezone(timezone.utc).isoformat().replace("+00:00", "Z"),
            "rescheduledBy": email,
            "reschedulingReason": "Prospective client requested rescheduling through the legal intake assistant",
            **({"lengthInMinutes": length_in_minutes} if length_in_minutes is not None else {}),
        }
        payload = await self._request(
            "POST", f"/bookings/{booking_uid}/reschedule", version="2026-02-25", json_body=body
        )
        return self._booking_summary(payload["data"])

    async def cancel_booking(self, booking_uid: str, *, reason: str) -> dict[str, Any]:
        payload = await self._request(
            "POST",
            f"/bookings/{booking_uid}/cancel",
            version="2026-02-25",
            json_body={
                "cancellationReason": reason,
                "cancelSubsequentBookings": False,
            },
        )
        return self._booking_summary(payload["data"])

    @staticmethod
    def _booking_summary(data: Any) -> dict[str, Any]:
        if not isinstance(data, dict):
            raise CalComError("Cal.com returned an ambiguous booking result")
        result: dict[str, Any] = {}
        for key in ("uid", "status", "start", "end"):
            value = data.get(key)
            if isinstance(value, (str, int, float)):
                result[key] = value
        event_type = data.get("eventType")
        if isinstance(event_type, dict) and isinstance(event_type.get("title"), str):
            result["eventType"] = {"title": event_type["title"][:160]}
        if not result:
            raise CalComError("Cal.com returned an incomplete booking result")
        return result
