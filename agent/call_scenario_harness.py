"""Deterministic, offline call rehearsal for the legal-intake voice runtime.

Run with: python agent/call_scenario_harness.py
This is a scripted control-flow simulation. It uses production phone/prompt/retry
policies with fake model and calendar adapters; it never calls providers.
"""

from __future__ import annotations

import json
import re
import sys
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

from main import (  # noqa: E402
    _clean_phone,
    _legal_intake_prompt_context,
    _opening_greeting,
    should_retry_voice_llm_error,
)


@dataclass
class TranscriptLine:
    role: str
    text: str


class FakeCalendar:
    """A write-counting calendar double. No network or tenant credentials are used."""

    def __init__(self) -> None:
        self.availability_reads = 0
        self.bookings: list[dict[str, str]] = []

    def next_opening(self) -> str:
        self.availability_reads += 1
        return "Tuesday, January 12 at 10:00 AM (America/New_York)"

    def recheck_slot(self, slot: str) -> bool:
        """Recheck a previously selected slot; every check is a fresh fake-calendar read."""
        self.availability_reads += 1
        return slot == "Tuesday, January 12 at 10:00 AM (America/New_York)"

    def create_booking(self, attendee: dict[str, str], slot: str) -> dict[str, str]:
        self.bookings.append({"attendee": attendee["name"], "slot": slot, "uid": "SIMULATED-BOOKING-001"})
        return self.bookings[-1]


class ScriptedLegalIntakeCall:
    """Deterministic caller/model adapter that exercises the production call contract."""

    def __init__(self) -> None:
        self.firm = {
            "tenant_id": "offline-call-rehearsal-tenant",
            "firm_name": "Northstar Legal Group",
            "timezone": "America/New_York",
            "greeting": "Thank you for calling Northstar Legal Group. How may I help you today?",
        }
        self.system_prompt = _legal_intake_prompt_context(self.firm)
        self.calendar = FakeCalendar()
        self.transcript: list[TranscriptLine] = [
            TranscriptLine("assistant", _opening_greeting(self.firm))
        ]
        self.state = "booking_intent"
        self.contact: dict[str, str] = {}
        self.phone_country_questions = 0
        self.phone_confirmation_questions = 0
        self.pending_slot: str | None = None
        self.booking_result: dict[str, str] | None = None

    def caller(self, text: str) -> str:
        self.transcript.append(TranscriptLine("user", text))
        answer = self._respond(text.strip())
        self.transcript.append(TranscriptLine("assistant", answer))
        return answer

    def _respond(self, text: str) -> str:
        lowered = text.casefold().strip(" .,!?:;")
        if self.state == "booking_intent":
            if any(word in lowered for word in ("book", "appointment", "consultation")):
                self.state = "identity"
                return "I'd be glad to help schedule a consultation. What is your full name?"
            return "Are you calling to schedule a consultation or discuss an existing matter?"

        if self.state == "identity":
            email_match = re.search(r"[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}", text, re.I)
            self.contact["name"] = re.sub(
                r"(?i)\bmy email is\b.*$",
                "",
                text[: email_match.start()] if email_match else text,
            ).strip(" ,.;") or "Test Caller"
            if email_match:
                self.contact["email"] = email_match.group(0).lower()
                self.state = "phone"
                return "Thank you. What is a safe callback phone number where we can reach you?"
            self.state = "email"
            return "What email address should the firm use to contact you?"

        if self.state == "email":
            email_match = re.search(r"[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}", text, re.I)
            if not email_match:
                return "Please provide a valid email address."
            self.contact["email"] = email_match.group(0).lower()
            self.state = "phone"
            return "Thank you. What is a safe callback phone number where we can reach you?"

        if self.state == "phone":
            try:
                normalized = _clean_phone(text)
            except ValueError:
                self.contact["phone_raw"] = text
                self.state = "phone_country"
                self.phone_country_questions += 1
                return "Which country issued your phone number?"
            self.contact["phone"] = normalized or ""
            self.state = "phone_confirmation"
            self.phone_confirmation_questions += 1
            return f"I have your callback number as {normalized}. Is that correct?"

        if self.state == "phone_country":
            try:
                normalized = _clean_phone(self.contact.get("phone_raw"), text)
            except ValueError:
                return "Please provide the full international callback number, including its country code."
            self.contact["phone"] = normalized or ""
            self.state = "phone_confirmation"
            self.phone_confirmation_questions += 1
            return f"I have your callback number as {normalized}. Is that correct?"

        if self.state == "phone_confirmation":
            if lowered in {"yes", "yes that's correct", "yes, that's correct", "correct", "that's right"}:
                self.state = "practice_area"
                return "Thank you. What type of legal matter would you like to discuss?"
            return "Please correct the callback number so I can record it accurately."

        if self.state == "practice_area":
            self.contact["practice_area"] = text
            self.state = "jurisdiction"
            return "Which state or jurisdiction is involved?"

        if self.state == "jurisdiction":
            self.contact["jurisdiction"] = text
            self.state = "opposing_party"
            return "Who is the opposing party or related person or organization? I only need the name for conflict screening."

        if self.state == "opposing_party":
            self.contact["opposing_party"] = text
            self.state = "availability"
            return "Thank you. Would you like me to check the next available consultation time?"

        if self.state == "availability":
            if not any(word in lowered for word in ("yes", "next", "available", "time", "slot")):
                return "I can check the firm's live consultation calendar when you are ready."
            self.pending_slot = self.calendar.next_opening()
            self.state = "slot_confirmation"
            return f"The simulated calendar has an opening on {self.pending_slot}. Would you like that time?"

        if self.state == "slot_confirmation":
            if lowered in {"that works", "that is fine", "sounds good"}:
                return (
                    f"I have {self.pending_slot} for you. Would you like me to book that time? "
                    "Please say yes, please book that time, or no."
                )
            if lowered in {"yes, please book that time", "yes please book that time", "book it", "please book it", "confirm"}:
                if not self.pending_slot or not self.calendar.recheck_slot(self.pending_slot):
                    self.pending_slot = self.calendar.next_opening()
                    return (
                        "That time is no longer available. The next simulated opening is "
                        f"{self.pending_slot}. Would you like me to book that time?"
                    )
                self.booking_result = self.calendar.create_booking(self.contact, self.pending_slot)
                self.state = "booked"
                message = (
                    f"Your simulated consultation is confirmed for {self.pending_slot}. "
                    "This offline rehearsal used a fake calendar; no real appointment was created."
                )
                return message
            return "I have not booked anything. Would you like another available time, or would you like me to book the time I just offered?"

        if self.state == "booked":
            return "The simulated consultation is confirmed. Is there anything else I can help with?"

        return "I'm sorry, I couldn't continue that test scenario."

    def resume_after_interruption(self) -> str:
        """Restore the call by rechecking the slot and requiring fresh spoken consent."""
        if self.state != "slot_confirmation" or not self.pending_slot:
            raise RuntimeError("This rehearsal is not at a resumable consultation-time step.")
        previous_slot = self.pending_slot
        self.booking_result = None
        self.transcript.append(TranscriptLine("system", "Connection interrupted; resuming from the last confirmed caller turn."))
        if self.calendar.recheck_slot(previous_slot):
            self.pending_slot = previous_slot
            self.state = "slot_confirmation"
            response = (
                "The connection briefly interrupted. Nothing has been booked. I rechecked "
                f"{self.pending_slot} against the simulated calendar and it is still available. "
                "Would you still like me to book that time? Please confirm yes or no."
            )
        else:
            self.pending_slot = self.calendar.next_opening()
            self.state = "slot_confirmation"
            response = (
                "The connection briefly interrupted. The earlier time is no longer available. "
                f"The next simulated opening is {self.pending_slot}. Would you like me to book that instead?"
            )
        self.transcript.append(TranscriptLine("assistant", response))
        return response

    def report(self) -> dict[str, Any]:
        return {
            "state": self.state,
            "contact": dict(self.contact),
            "phoneCountryQuestions": self.phone_country_questions,
            "phoneConfirmationQuestions": self.phone_confirmation_questions,
            "availabilityReads": self.calendar.availability_reads,
            "bookingCount": len(self.calendar.bookings),
            "bookingUid": (self.booking_result or {}).get("uid"),
            "browserApprovalRequested": False,
            "transcript": [asdict(line) for line in self.transcript],
        }


def _retry_policy_scenarios() -> dict[str, bool]:
    base = {
        "provider": "gemini",
        "error_code": "provider_error",
        "fatal": False,
        "processor_usable": True,
        "retry_count": 0,
        "active_tools": 0,
        "pending_approvals": 0,
        "mutating_tool_used": False,
        "assistant_response_started": False,
        "session_closing": False,
    }
    return {
        "transient_gemini_error_allows_one_retry": should_retry_voice_llm_error(**base),
        "second_retry_is_blocked": not should_retry_voice_llm_error(**{**base, "retry_count": 1}),
        "pending_approval_blocks_retry": not should_retry_voice_llm_error(**{**base, "pending_approvals": 1}),
        "active_tool_blocks_retry": not should_retry_voice_llm_error(**{**base, "active_tools": 1}),
        "completed_write_blocks_retry": not should_retry_voice_llm_error(**{**base, "mutating_tool_used": True}),
        "partial_assistant_output_blocks_retry": not should_retry_voice_llm_error(**{**base, "assistant_response_started": True}),
        "fatal_error_blocks_retry": not should_retry_voice_llm_error(**{**base, "fatal": True}),
        "unusable_processor_blocks_retry": not should_retry_voice_llm_error(**{**base, "processor_usable": False}),
        "provider_auth_error_blocks_retry": not should_retry_voice_llm_error(**{**base, "error_code": "provider_auth_rejected"}),
    }


def run_resume_recovery_scenario() -> dict[str, Any]:
    """Rehearse a socket drop after time selection and before fresh spoken consent."""
    call = ScriptedLegalIntakeCall()
    call.caller("I'd like to book an appointment.")
    call.caller("Jordan Reed. My email is jordan@example.test.")
    call.caller("4155550100.")
    call.caller("America")
    call.caller("Yes, that's correct.")
    call.caller("A contract dispute.")
    call.caller("New York.")
    call.caller("Example Holdings.")
    call.caller("Yes, please check the next available consultation.")
    if call.state != "slot_confirmation":
        raise AssertionError(f"Expected slot_confirmation before interruption, got {call.state}")
    stale_slot = call.pending_slot
    recovery_message = call.resume_after_interruption()
    no_write_before_reconfirmation = call.calendar.bookings == [] and call.booking_result is None
    fresh_availability_check = call.calendar.availability_reads == 2 and call.pending_slot == stale_slot
    vague_response_still_safe = call.caller("That works.") and call.calendar.bookings == []
    fresh_confirmation = call.caller("Yes, please book that time.")
    spoken_consent_accepted = call.state == "booked" and len(call.calendar.bookings) == 1
    return {
        "passed": all((no_write_before_reconfirmation, fresh_availability_check, vague_response_still_safe, spoken_consent_accepted)),
        "scenario": "resume_after_time_selection_before_spoken_confirmation",
        "providerCalls": 0,
        "realCalendarWrites": 0,
        "noWriteBeforeReconfirmation": no_write_before_reconfirmation,
        "freshAvailabilityCheck": fresh_availability_check,
        "vagueResponseDidNotBook": vague_response_still_safe,
        "freshSpokenConsentAccepted": spoken_consent_accepted,
        "exactlyOneSimulatedWrite": spoken_consent_accepted,
        "recoveryMessage": recovery_message,
        "confirmationMessage": fresh_confirmation,
        "call": call.report(),
    }


def run_full_call_scenario() -> dict[str, Any]:
    call = ScriptedLegalIntakeCall()
    call.caller("I'd like to book an appointment.")
    call.caller("Jordan Reed. My email is jordan@example.test.")
    call.caller("4155550100.")
    after_country_question = call.caller("America")
    call.caller("Yes, that's correct.")
    call.caller("A contract dispute.")
    call.caller("New York.")
    call.caller("Example Holdings.")
    call.caller("Yes, please check the next available consultation.")
    call.caller("That works.")
    not_booked_without_clear_consent = call.state == "slot_confirmation" and call.calendar.bookings == []
    booking_message = call.caller("Yes, please book that time.")

    prompt = call.system_prompt
    prompt_contract = {
        "uses_live_firm_local_date": "Current firm-local date and time:" in prompt,
        "country_answer_is_not_reasked": ("Do not ask for the country or code" in prompt and "again after it has been answered" in prompt),
        "booking_intent_survives_conflict_screening": "Do not abandon or interrupt that booking flow" in prompt,
        "demo_transfer_is_not_misrepresented": "Never say \"please hold while I transfer you\"" in prompt,
    }
    phone_contract = (
        call.contact.get("phone") == "+14155550100"
        and " +14155550100" in f" {after_country_question}"
        and "Which country" not in after_country_question
        and call.phone_country_questions == 1
        and call.phone_confirmation_questions == 1
    )
    booking_contract = (
        call.state == "booked"
        and call.calendar.availability_reads == 2
        and len(call.calendar.bookings) == 1
        and "fake calendar" in booking_message
        and not call.report()["browserApprovalRequested"]
    )
    retry_contract = _retry_policy_scenarios()
    recovery_scenario = run_resume_recovery_scenario()
    passed = (
        all(prompt_contract.values())
        and phone_contract
        and booking_contract
        and not_booked_without_clear_consent
        and all(retry_contract.values())
        and recovery_scenario["passed"]
    )
    return {
        "passed": passed,
        "scenario": "full_legal_intake_booking_offline",
        "browserApprovalRequested": False,
        "notBookedWithoutClearSpokenConsent": not_booked_without_clear_consent,
        "recoveryScenario": recovery_scenario,
        "providerCalls": 0,
        "realCalendarWrites": 0,
        "promptContract": prompt_contract,
        "phoneContract": phone_contract,
        "bookingContract": booking_contract,
        "retrySafety": retry_contract,
        "call": call.report(),
    }


def main() -> int:
    report = run_full_call_scenario()
    print(json.dumps(report, indent=2, sort_keys=True))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
