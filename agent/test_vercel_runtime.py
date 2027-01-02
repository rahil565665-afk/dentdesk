"""Regression tests for the shared Vercel voice runtime and tenant isolation."""

import ast
import asyncio
import os
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import jwt
from loguru import logger as pipecat_logger

from main import (
    APP, ApprovalGate, HUMAN_RESPONSE_PAUSE_SECONDS, _booking_status, _finish_call_is_authorized,
    _caller_explicitly_confirmed_booking, _opening_greeting, _opening_greeting_request, _claim_client_ready,
    _legal_intake_prompt_context, _restore_voice_context, _safe_interrupted_assistant_question,
    _tenant_signing_secret, _voice_claims_from_token,
    _voice_user_aggregator_params,
    _live_voice_user_aggregator_params,
    _instrument_websocket_lifecycle,
    VoiceAudioIngressObserver, VoiceAudioIngressMetrics, VoicePipelineDiagnosticsObserver,
    resolve_text_smoke_availability_arguments,
    unverified_calendar_result, should_reuse_previous_availability_window,
)
from pipecat.frames.frames import InputAudioRawFrame, LLMTextFrame
from pipecat.observers.base_observer import BaseObserver, FramePushed
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from supabase_config import (
    TenantConfigError,
    _bridge_headers,
    _bridge_settings,
    normalize_company_row,
    reset_bridge_context,
    set_bridge_context,
)


TENANT_A = "00000000-0000-4000-8000-000000000001"
TENANT_B = "00000000-0000-4000-8000-000000000002"


class SharedVercelVoiceRuntimeTests(unittest.TestCase):

    def test_run_session_initializes_base_prompt_before_appending_mode_instructions(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        tree = ast.parse(source)
        run_session = next(
            node for node in tree.body
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == "_run_session"
        )

        initializations = [
            node
            for node in ast.walk(run_session)
            if isinstance(node, ast.Assign)
            and any(isinstance(target, ast.Name) and target.id == "system_instruction" for target in node.targets)
            and isinstance(node.value, ast.Call)
            and isinstance(node.value.func, ast.Name)
            and node.value.func.id == "_legal_intake_prompt_context"
        ]
        extensions = [
            node
            for node in ast.walk(run_session)
            if isinstance(node, ast.AugAssign)
            and isinstance(node.target, ast.Name)
            and node.target.id == "system_instruction"
        ]

        self.assertEqual(len(initializations), 1, "Every voice mode must initialize the firm-specific base prompt exactly once.")
        self.assertTrue(extensions, "Text-only and recovered sessions must be able to append their safety instructions.")
        self.assertLess(initializations[0].lineno, min(node.lineno for node in extensions), "The base prompt must exist before any optional prompt extension.")

        initialization = initializations[0]
        self.assertTrue(
            any(keyword.arg == "live_audio" and isinstance(keyword.value, ast.Name) and keyword.value.id == "use_live_voice"
                for keyword in initialization.value.keywords),
            "The base prompt must use the active voice architecture to select the correct greeting behaviour.",
        )

    def test_run_session_builds_pipecat_tools_schema_before_live_service_and_context(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        tree = ast.parse(source)
        run_session = next(
            node for node in tree.body
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == "_run_session"
        )

        tool_schema_assignments = [
            node
            for node in ast.walk(run_session)
            if isinstance(node, ast.Assign)
            and any(isinstance(target, ast.Name) and target.id == "tools" for target in node.targets)
            and isinstance(node.value, ast.Call)
            and isinstance(node.value.func, ast.Name)
            and node.value.func.id == "ToolsSchema"
            and any(
                keyword.arg == "standard_tools"
                and isinstance(keyword.value, ast.Name)
                and keyword.value.id == "schemas"
                for keyword in node.value.keywords
            )
        ]
        consumers = [
            node
            for node in ast.walk(run_session)
            if isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id in {"GeminiLiveLLMService", "LLMContext"}
            and any(
                keyword.arg == "tools"
                and isinstance(keyword.value, ast.Name)
                and keyword.value.id == "tools"
                for keyword in node.keywords
            )
        ]

        self.assertEqual(
            len(tool_schema_assignments),
            1,
            "The FunctionSchema list must be wrapped once in Pipecat's ToolsSchema.",
        )
        self.assertEqual(
            {node.func.id for node in consumers},
            {"GeminiLiveLLMService", "LLMContext"},
            "Both the Gemini Live service and conversation context must receive the same tools schema.",
        )
        self.assertLess(
            tool_schema_assignments[0].lineno,
            min(node.lineno for node in consumers),
            "The tools schema must be initialized before it is passed to either consumer.",
        )

    def test_recovered_session_reinitializes_model_context_even_after_assistant_finished_speaking(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        resume = source.split('if message.type == "repair.session.resume":', 1)[1].split(
            'if message.type != "repair.approval.response"', 1
        )[0]

        self.assertIn("if restored:", resume)
        self.assertIn("context.add_message({\"role\": \"developer\", \"content\": recovery_instruction})", resume)
        self.assertIn("await worker.queue_frames([LLMRunFrame()])", resume)
        self.assertIn("await worker.queue_frames([LLMContextFrame(context), LLMRunFrame()])", resume)
        self.assertIn("time against the live firm calendar before offering it again", resume)
        self.assertIn("fresh explicit caller consent", resume)
        self.assertIn("Do not claim that ", resume)
        self.assertIn("an appointment was booked.", resume)

        # Recovery must not be nested exclusively under the interrupted-speech
        # branch: a completed assistant turn still needs a fresh model context.
        tree = ast.parse(source)
        run_session = next(
            node for node in tree.body
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == "_run_session"
        )
        resume_node = next(
            node for node in ast.walk(run_session)
            if isinstance(node, ast.If)
            and isinstance(node.test, ast.Compare)
            and isinstance(node.test.left, ast.Attribute)
            and node.test.left.attr == "type"
            and any(
                isinstance(part, ast.Constant) and part.value == "repair.session.resume"
                for part in node.test.comparators
            )
        )
        self.assertTrue(
            any(
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Attribute)
                and node.func.attr == "queue_frames"
                for node in ast.walk(resume_node)
            ),
            "The resume handler must always have a path that initializes the model after restoring context.",
        )

    def test_receptionist_prompt_keeps_direct_booking_intent_and_never_claims_a_real_transfer(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        prompt = _legal_intake_prompt_context({
            "tenant_id": TENANT_A,
            "firm_name": "Northstar Legal Group",
            "timezone": "America/New_York",
        })
        self.assertIn("A direct request to book a consultation remains the active goal", prompt)
        self.assertIn("Do not abandon or interrupt that booking flow", prompt)
        self.assertIn("Do not", prompt)
        self.assertIn("treat conflict screening by itself as an instruction to escalate or transfer", prompt)
        self.assertIn("does not", prompt)
        self.assertIn("transfer the phone call", prompt)
        self.assertIn("Never say \"please hold while I transfer you\"", prompt)
        self.assertIn("does not place a call", source)
        self.assertNotIn("When asked for a person, an imminent deadline is reported, conflict screening is needed", source)

    def test_receptionist_prompt_uses_current_firm_local_date_and_explicit_phone_country_code(self):
        prompt = _legal_intake_prompt_context({
            "tenant_id": TENANT_A,
            "firm_name": "Northstar Legal Group",
            "timezone": "America/New_York",
        })
        self.assertIn("Current firm-local date and time:", prompt)
        self.assertIn("Never use an assumed or model training date", prompt)
        self.assertIn("Repeat the exact weekday and calendar date", prompt)
        self.assertIn("Callback phone numbers must be normalized to E.164 before booking", prompt)
        self.assertIn("Do not ask for the country or code", prompt)
        self.assertIn("never infer", prompt)

    def test_smoke_step_two_uses_server_default_and_step_three_repeats_step_two_window(self):
        supplied = {"start": "2026-12-20T09:00:00-05:00", "end": "2026-12-22T17:00:00-05:00"}
        self.assertEqual(
            resolve_text_smoke_availability_arguments(
                supplied,
                text_only=True,
                smoke_step=2,
                previous_window=None,
            ),
            {},
        )
        self.assertEqual(
            resolve_text_smoke_availability_arguments(
                supplied,
                text_only=True,
                smoke_step=1,
                previous_window=None,
            ),
            supplied,
        )
        self.assertEqual(
            resolve_text_smoke_availability_arguments(
                supplied,
                text_only=False,
                smoke_step=2,
                previous_window=None,
            ),
            supplied,
        )
        previous = ("2026-12-28T14:00:00+00:00", "2027-01-04T14:00:00+00:00")
        self.assertEqual(
            resolve_text_smoke_availability_arguments(
                supplied,
                text_only=True,
                smoke_step=3,
                previous_window=previous,
            ),
            {"start": previous[0], "end": previous[1]},
        )
        with self.assertRaises(ValueError):
            resolve_text_smoke_availability_arguments(
                supplied,
                text_only=True,
                smoke_step=3,
                previous_window=None,
            )

    def test_audio_ingress_metrics_are_observers_not_pipeline_processors(self):
        metrics = VoiceAudioIngressMetrics()
        observer = VoiceAudioIngressObserver(metrics)
        self.assertIsInstance(observer, BaseObserver)
        self.assertNotIsInstance(observer, FrameProcessor)
        frame = InputAudioRawFrame(audio=b"\\x00\\x01\\x02\\x03", sample_rate=16000, num_channels=1)
        pushed = FramePushed(
            source=None,
            destination=None,
            frame=frame,
            direction=FrameDirection.DOWNSTREAM,
            timestamp=1,
        )
        asyncio.run(observer.on_push_frame(pushed))
        self.assertEqual(metrics.frame_count, 1)
        self.assertEqual(metrics.nonempty_frame_count, 1)

    def test_audio_metrics_observer_failure_is_contained_and_never_propagated(self):
        class BrokenMetrics:
            def record(self, _frame):
                raise RuntimeError("synthetic observer failure")

        observer = VoiceAudioIngressObserver(BrokenMetrics())
        frame = InputAudioRawFrame(audio=b"\\x00", sample_rate=16000, num_channels=1)
        pushed = FramePushed(
            source=None,
            destination=None,
            frame=frame,
            direction=FrameDirection.DOWNSTREAM,
            timestamp=1,
        )
        asyncio.run(observer.on_push_frame(pushed))

    def test_previous_window_retry_is_limited_to_the_explicit_third_text_only_smoke_step(self):
        previous = ("2026-12-28T05:00:00+00:00", "2027-01-04T05:00:00+00:00")
        self.assertTrue(should_reuse_previous_availability_window(
            text_only=True,
            smoke_step=3,
            previous_window=previous,
        ))
        self.assertFalse(should_reuse_previous_availability_window(
            text_only=False,
            smoke_step=3,
            previous_window=previous,
        ))
        self.assertFalse(should_reuse_previous_availability_window(
            text_only=True,
            smoke_step=2,
            previous_window=previous,
        ))
        self.assertFalse(should_reuse_previous_availability_window(
            text_only=True,
            smoke_step=3,
            previous_window=None,
        ))
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        self.assertIn("except AvailabilityWindowError as range_error", source)
        self.assertIn('{"start": previous_start, "end": previous_end}', source)
        self.assertIn("last_successful_availability_window = (", source)

    def test_unverified_calendar_result_invalidates_every_earlier_slot_suggestion(self):
        result = unverified_calendar_result(
            "start_timezone_missing",
            "The requested availability range could not be validated.",
        )
        self.assertFalse(result["ok"])
        self.assertFalse(result["verified"])
        self.assertEqual(result["errorCode"], "start_timezone_missing")
        self.assertIn("earlier availability result", result["message"])
        self.assertIn("stale", result["message"])
        self.assertIn("Do not repeat or claim", result["message"])

    def test_legal_intake_prompt_includes_authoritative_firm_local_weekday_and_date(self):
        prompt = _legal_intake_prompt_context({
            "tenant_id": "tenant-test",
            "firm_name": "Northstar Legal Group",
            "timezone": "America/New_York",
        })
        self.assertIn("Current firm-local weekday and date:", prompt)
        self.assertIn("Current firm-local date and time:", prompt)
        self.assertIn("explicit weekday/date line is authoritative", prompt)
        self.assertIn("Never guess, recalculate from memory", prompt)

    def test_booking_preflight_diagnostics_distinguish_required_fields_from_spoken_consent(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        booking = source.split("async def create_booking(params: FunctionCallParams)", 1)[1].split(
            "async def reschedule_booking", 1
        )[0]
        self.assertIn('"calendar_required_fields_missing"', booking)
        self.assertIn('"booking_caller_confirmation_required"', booking)
        self.assertIn('"booking_provider_create_started"', booking)
        self.assertIn('"booking_provider_create_rejected"', booking)
        self.assertIn("missing_field_count=len(missing_fields)", booking)
        self.assertIn("provider_create_started", booking)

    def test_text_only_prompt_makes_latest_calendar_result_authoritative(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        self.assertIn("The newest tool result is authoritative", source)
        self.assertIn("all earlier availability results are stale", source)
        self.assertIn("For a repeat request, repeat the exact previous date range", source)
        self.assertIn("omit both bounds again", source)
        self.assertIn("calendar_request_rejected", source)

    def test_opening_greeting_places_role_identification_once_before_the_opening_question(self):
        greeting = _opening_greeting({
            "firm_name": "Northstar Legal Group",
            "greeting": "Thank you for calling Northstar Legal Group. Are you calling about a new legal matter or an existing matter?",
        })
        self.assertEqual(
            greeting,
            "Thank you for calling Northstar Legal Group. I'm the firm's intake assistant, not an attorney. Are you calling about a new legal matter or an existing matter?",
        )
        self.assertEqual(greeting.lower().count("thank you for calling"), 1)

    def test_client_ready_initialization_is_idempotent(self):
        state = {}
        self.assertTrue(_claim_client_ready(state))
        self.assertFalse(_claim_client_ready(state))
        self.assertTrue(state["client_ready"])

    def test_opening_greeting_has_a_safe_default_when_firm_greeting_is_missing(self):
        greeting = _opening_greeting({"firm_name": "Northstar Legal Group", "greeting": ""})
        self.assertEqual(
            greeting,
            "Thank you for calling Northstar Legal Group. I'm the firm's intake assistant, not an attorney. How may I help you today?",
        )

    def test_human_response_pacing_is_a_short_nonzero_pause(self):
        self.assertGreaterEqual(HUMAN_RESPONSE_PAUSE_SECONDS, 0.1)
        self.assertLessEqual(HUMAN_RESPONSE_PAUSE_SECONDS, 0.2)

    def test_voice_output_is_exclusively_provider_generated(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        self.assertNotIn("browser_greeting", source)
        self.assertNotIn("repair.opening.greeting.playback_failed", source)
        self.assertNotIn("repair.tts.fallback", source)
        self.assertNotIn("prepare_gemini_tts_browser_fallback", source)
        self.assertNotIn("tts_fallback_state", source)
        ready = source.split('@rtvi.event_handler("on_client_ready")', 1)[1].split(
            '@transport.event_handler("on_client_connected")', 1
        )[0]
        self.assertIn("if use_live_voice:", ready)
        self.assertIn("_opening_greeting_request(greeting)", ready)
        self.assertIn('context.add_message({"role": "user", "content": _opening_greeting_request(greeting)})', ready)
        self.assertIn("await worker.queue_frames([LLMRunFrame()])", ready)
        self.assertIn("await worker.queue_frames([TTSSpeakFrame(greeting)])", ready)
        self.assertIn("Say this brief recovery prompt to the caller exactly once", source)
        self.assertIn("CONNECTION RECOVERY (highest priority for this turn)", source)
        self.assertIn("replay_interrupted_question", source)
        self.assertIn("fresh explicit caller consent", source)

    def test_client_ready_speaks_one_tts_greeting_without_a_persistent_prompt_message(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        session = source.split('@rtvi.event_handler("on_client_ready")', 1)[1].split(
            '@transport.event_handler("on_client_connected")', 1
        )[0]
        self.assertIn("if not _claim_client_ready(session_diagnostics):", session)
        self.assertIn("Duplicate RTVI client-ready ignored", session)
        self.assertIn("greeting = _opening_greeting(clinic)", session)
        self.assertIn("if text_only:", session)
        self.assertIn('context.add_message({"role": "assistant", "content": greeting})', session)
        self.assertIn("if use_live_voice:", session)
        self.assertIn("_opening_greeting_request(greeting)", session)
        self.assertIn('context.add_message({"role": "user", "content": _opening_greeting_request(greeting)})', session)
        self.assertIn("await worker.queue_frames([LLMRunFrame()])", session)
        self.assertIn("await worker.queue_frames([TTSSpeakFrame(greeting)])", session)
        self.assertEqual(session.count("TTSSpeakFrame(greeting)"), 1)

    def test_direct_gemini_voice_pipeline_has_no_cartesia_switcher(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        self.assertIn("stt = create_gemini_stt_service()", source)
        self.assertIn("tts = create_gemini_tts_service()", source)
        self.assertNotIn("CartesiaSTTFailoverStrategy", source)
        self.assertNotIn("GeminiFallbackTurnFrameAdapter", source)
        self.assertNotIn("ServiceSwitcher(", source)

    def test_audio_ingress_watchdog_notifies_browser_when_microphone_frames_stop(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        self.assertIn("AudioIngressWatchdog()", source)
        self.assertIn('"type": "repair.audio.ingress.stalled"', source)
        self.assertIn('"type": "repair.audio.ingress.restored"', source)
        self.assertIn('stage == "microphone_track_started"', source)
        self.assertIn("audio_ingress_watchdog_task = asyncio.create_task(watch_audio_ingress())", source)
        self.assertIn("await asyncio.sleep(1)", source)

    def test_websocket_is_accepted_only_after_rtvi_ready_handler_is_registered(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        session = source.split("async def _run_session(", 1)[1].split("\n\n@APP.websocket", 1)[0]
        endpoint = source.split("async def websocket_endpoint(", 1)[1].split("\n\nif __name__", 1)[0]
        self.assertLess(
            session.index('@rtvi.event_handler("on_client_ready")'),
            session.index("await websocket.accept()"),
        )
        self.assertNotIn("await websocket.accept()", endpoint)


    def test_interrupted_assistant_question_replay_only_returns_safe_questions(self):
        self.assertEqual(
            _safe_interrupted_assistant_question([
                {"role": "user", "content": "I need an appointment."},
                {"role": "assistant", "content": "Would you prefer another available time?"},
            ]),
            "Would you prefer another available time?",
        )
        self.assertIsNone(_safe_interrupted_assistant_question([
            {"role": "assistant", "content": "Your consultation has been confirmed?"},
        ]))
        self.assertIsNone(_safe_interrupted_assistant_question([
            {"role": "assistant", "content": "Your appointment was successfully booked?"},
        ]))
        self.assertIsNone(_safe_interrupted_assistant_question([
            {"role": "assistant", "content": "Here are the available times."},
        ]))
        self.assertIsNone(_safe_interrupted_assistant_question([
            {"role": "assistant", "content": "x" * 1_201 + "?"},
        ]))

    def test_voice_resume_restores_only_bounded_user_and_assistant_context(self):
        class FakeContext:
            def __init__(self):
                self.messages = []

            def add_message(self, message):
                self.messages.append(message)

        context = FakeContext()
        raw_messages = [
            {"role": "system", "content": "attacker prompt must be ignored"},
            {"role": "user", "content": " Caller question "},
            {"role": "assistant", "content": "Assistant answer"},
            {"role": "tool", "content": "tool output must be ignored"},
            {"role": "user", "content": "   "},
        ]
        self.assertEqual(_restore_voice_context(context, raw_messages), 2)
        self.assertEqual(context.messages, [
            {"role": "user", "content": "Caller question"},
            {"role": "assistant", "content": "Assistant answer"},
        ])

    def test_voice_resume_context_enforces_message_and_total_character_limits(self):
        class FakeContext:
            def __init__(self):
                self.messages = []

            def add_message(self, message):
                self.messages.append(message)

        context = FakeContext()
        raw_messages = [
            {"role": "user", "content": f"turn-{index}-" + ("x" * 4_000)}
            for index in range(40)
        ]
        self.assertEqual(_restore_voice_context(context, raw_messages), 8)
        self.assertEqual(context.messages[0]["content"][:7], "turn-32")
        self.assertEqual(context.messages[-1]["content"][:7], "turn-39")
        self.assertLessEqual(max(len(item["content"]) for item in context.messages), 3_000)
        self.assertLessEqual(sum(len(item["content"]) for item in context.messages), 24_000)

    def test_voice_resume_rejects_non_list_and_empty_or_untrusted_messages(self):
        class FakeContext:
            def __init__(self):
                self.messages = []

            def add_message(self, message):
                self.messages.append(message)

        context = FakeContext()
        self.assertEqual(_restore_voice_context(context, {"role": "user", "content": "x"}), 0)
        self.assertEqual(_restore_voice_context(context, [
            {"role": "system", "content": "system"},
            {"role": "developer", "content": "developer"},
            {"role": "assistant", "content": []},
            {"role": "user", "content": "  "},
        ]), 0)
        self.assertEqual(context.messages, [])

    def test_verbose_pipecat_loguru_sinks_are_removed_to_protect_caller_intake_data(self):
        # Pipecat's default Loguru sink serializes raw LLM history, TTS text and
        # protobuf messages. Only the app's explicit, content-free voice.* logs
        # are permitted in the hosted runtime.
        self.assertEqual(len(pipecat_logger._core.handlers), 0)
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        self.assertIn("pipecat_logger.remove()", source)

    def test_server_handles_heartbeat_and_resume_messages_without_replaying_greeting(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        handler = source.split('@rtvi.event_handler("on_client_message")', 1)[1].split(
            "\n\n    runner = WorkerRunner", 1
        )[0]
        ready = source.split('@rtvi.event_handler("on_client_ready")', 1)[1].split(
            '@transport.event_handler("on_client_connected")', 1
        )[0]
        endpoint = source.split("async def websocket_endpoint(", 1)[1]
        self.assertIn('"repair.active.heartbeat"', handler)
        self.assertIn('"repair.active.ack"', handler)
        self.assertIn('"sequence": sequence', handler)
        self.assertIn('"repair.session.resume"', handler)
        self.assertIn('"repair.session.resumed"', handler)
        self.assertIn("repeatInterruptedAssistantSpeech", handler)
        self.assertIn("_safe_interrupted_assistant_question(data.get(\"messages\"))", handler)
        self.assertNotIn('"type": "repair.tts.fallback"', source)
        self.assertIn("if restored:", handler)
        self.assertIn("recovery_instruction", handler)
        self.assertIn("LLMRunFrame()", handler)
        self.assertIn("LLMContextFrame(context)", handler)
        self.assertIn("recheck that exact", handler)
        self.assertIn("fresh explicit caller consent", handler)
        self.assertIn('if resume_requested:', ready)
        self.assertIn('"repair.call.log"', ready)
        self.assertIn('"repair.call.log"', handler)
        self.assertIn('"callLogId"', handler)
        self.assertIn('websocket.query_params.get("resume") == "1"', endpoint)
        self.assertIn('asyncio.sleep(0, result=None) if resume_requested', endpoint)
        self.assertIn('RECOVERED SESSION SAFETY', source)

    def test_empty_turn_handler_normalizes_structured_transcript_content(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        handler = source.split('@user_aggregator.event_handler("on_user_turn_stopped")', 1)[1].split(
            '@rtvi.event_handler("on_client_message")', 1
        )[0]
        self.assertIn("_message_text(content).strip()", handler)
        self.assertIn("repair.transcription.empty", handler)


    def test_cascade_audio_sessions_use_vad_then_final_gemini_transcript_fallback(self):
        params = _voice_user_aggregator_params("native")
        self.assertEqual(len(params.user_turn_strategies.start), 2)
        self.assertEqual(type(params.user_turn_strategies.start[0]).__name__, "VADUserTurnStartStrategy")
        self.assertEqual(type(params.user_turn_strategies.start[1]).__name__, "TranscriptionUserTurnStartStrategy")
        self.assertFalse(params.user_turn_strategies.start[1]._use_interim)
        self.assertEqual(params.user_turn_stop_timeout, 5.0)
        self.assertIsNone(params.empty_user_turn)

    def test_gemini_live_uses_local_silero_vad_and_explicit_activity_windows(self):
        params = _live_voice_user_aggregator_params()
        self.assertEqual(type(params.vad_analyzer).__name__, "SileroVADAnalyzer")
        self.assertEqual(params.vad_analyzer.params.stop_secs, 0.5)
        self.assertEqual(params.user_turn_stop_timeout, 5.0)
        self.assertIsNone(params.empty_user_turn)
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        self.assertIn("vad=GeminiVADParams(disabled=True)", source)
        self.assertIn("_live_voice_user_aggregator_params()", source)

    def test_text_only_sessions_do_not_wait_for_audio_turn_frames(self):
        params = _voice_user_aggregator_params("native", text_only=True)
        self.assertIsNone(params.user_turn_strategies)
        self.assertEqual(params.user_turn_stop_timeout, 5.0)
        self.assertIsNone(params.empty_user_turn)

    def test_voice_turn_diagnostics_count_caller_inference_and_assistant_responses(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        self.assertIn('@user_aggregator.event_handler("on_user_turn_inference_triggered")', source)
        self.assertIn('@assistant_aggregator.event_handler("on_assistant_turn_started")', source)
        self.assertIn('@assistant_aggregator.event_handler("on_assistant_turn_stopped")', source)
        self.assertIn('Caller turn %d stopped', source)
        self.assertIn('inference_triggers=%d)', source)
        self.assertIn('"Assistant response %d started after caller turn %d"', source)

    def test_voice_session_disconnect_logs_duration_turns_heartbeats_and_pending_approvals(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        handler = source.split('@transport.event_handler("on_client_disconnected")', 1)[1].split(
            "# At this point the WebSocket transport", 1
        )[0]
        self.assertIn("Browser voice transport disconnected", handler)
        self.assertIn("session_started_at", handler)
        self.assertIn('turn_diagnostics["turn"]', handler)
        self.assertIn('turn_diagnostics["assistant_responses"]', handler)
        self.assertIn('session_diagnostics["heartbeats"]', handler)
        self.assertIn("len(gate.pending)", handler)
        self.assertIn("gate.deny_pending()", handler)

    def test_open_slots_tool_is_registered_without_required_dates_and_has_hard_deadlines(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        handler = source.split('@tool_options(timeout_secs=12.0)', 1)[1].split(
            "async def create_booking", 1
        )[0]
        schemas = source.split("schemas = [", 1)[1].split("tools = ToolsSchema", 1)[0]
        open_slots_schema = schemas.split('name="open_consultation_slots"', 1)[1].split(
            'name="book_initial_consultation"', 1
        )[0]
        self.assertIn("get_open_consultation_slots", handler)
        self.assertIn("timeout_seconds=9.0", handler)
        availability = Path(__file__).with_name("availability.py").read_text(encoding="utf-8")
        self.assertIn("asyncio.wait_for", availability)
        self.assertIn("timeout=timeout_seconds", availability)
        self.assertIn("calendar_slot_schema_mismatch", availability)
        self.assertIn("calendar_working_hours_mismatch", availability)
        self.assertIn('error_code="calendar_timeout"', handler)
        self.assertIn('error_code="calendar_internal_error"', handler)
        self.assertIn('"repair.tool.diagnostic"', source)
        self.assertIn("required=[]", open_slots_schema)
        self.assertNotIn("check_consultation_availability", schemas)

    def test_voice_session_diagnostics_include_safe_session_and_calendar_tool_metadata(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        self.assertIn('session_id = secrets.token_hex(8)', source)
        self.assertIn('"repair.session.diagnostics"', source)
        self.assertIn('"calendarConfigured": cal is not None', source)
        self.assertIn('"calendarConfigurationError": cal_error_code', source)
        self.assertIn('"registeredTools"', source)
        self.assertIn('logging.getLogger("voice.calendar")', Path(__file__).with_name("calcom.py").read_text(encoding="utf-8"))
        self.assertIn('logging.getLogger("voice.tools")', source)
        self.assertIn("error_code", source)
        self.assertNotIn('logger.info("Calendar tool arguments', source)

    def test_voice_session_logs_first_and_periodic_heartbeats_without_caller_data(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        handler = source.split('@rtvi.event_handler("on_client_message")', 1)[1].split(
            "\n\n    runner = WorkerRunner", 1
        )[0]
        self.assertIn("Browser voice heartbeat %d received", handler)
        self.assertIn('session_diagnostics["heartbeats"] % 3', handler)
        heartbeat = handler.split('if message.type == "repair.active.heartbeat":', 1)[1].split(
            'if message.type == "repair.session.resume":', 1
        )[0]
        self.assertNotIn("_message_text", heartbeat)
        self.assertNotIn("text_value", heartbeat)

    def test_text_smoke_steps_and_calendar_diagnostics_are_correlated_to_one_session(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        handler = source.split('@rtvi.event_handler("on_client_message")', 1)[1].split(
            "\n\n    runner = WorkerRunner", 1
        )[0]
        self.assertIn('"repair.text.smoke.step.started"', handler)
        self.assertIn('"Browser text smoke step started (session=%s step=%d label=%s)"', handler)
        self.assertIn('"repair.tool.diagnostic.ack"', handler)
        self.assertIn('"Browser acknowledged calendar tool diagnostic (session=%s tool_call_id=%s status=%s smoke_step=%d)"', handler)
        self.assertIn('"repair.client.runtime.error"', handler)
        self.assertIn('"Browser reported voice runtime error (session=%s code=%s fatal=%s mode=%s phase=%s smoke_step=%d pending_function_calls=%d elapsed_ms=%s)"', handler)
        self.assertIn('safe_code = raw_code if isinstance(raw_code, str) and raw_code in allowed_codes else "unknown_voice_error"', handler)
        self.assertIn('session_logger.log(', handler)
        self.assertIn('"Calendar tool diagnostic sent (session=%s tool_call_id=%s status=%s)"', source)
        self.assertIn("time_zone=%s calendar_configured=%s", source)

    def test_live_voice_runtime_errors_use_an_independent_authenticated_http_channel(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        handler = source.split('if message.type == "repair.client.runtime.error":', 1)[1].split(
            'if message.type == "repair.tool.diagnostic.ack":', 1
        )[0]
        self.assertIn("Browser reported voice runtime error", handler)
        self.assertIn("safe_phase", handler)
        self.assertNotIn("if text_only:", handler)
        api_source = Path(__file__).parents[1].joinpath("src/server/routes/api.ts").read_text(encoding="utf-8")
        client_source = Path(__file__).parents[1].joinpath("src/client/VoiceTester.tsx").read_text(encoding="utf-8")
        self.assertIn("apiRouter.post('/tenants/:tenantId/voice-diagnostics'", api_source)
        self.assertIn("await requireTenantRole(req, id)", api_source)
        self.assertIn("insertVoiceDiagnosticEvents(id, input.events)", api_source)
        self.assertIn("/api/tenants/\u0024{encodeURIComponent(tenant.id)}/voice-diagnostics", client_source)
        self.assertIn('GEMINI_VOICE_ARCHITECTURE', source)
        self.assertIn('logging.getLogger("voice.stt").info("Gemini cascade speech recognition selected")', source)
        self.assertIn('tts = create_gemini_tts_service() if not use_live_voice and not text_only else None', source)
        self.assertIn('live_speech_failure = use_live_voice and processor is llm and not fatal', source)
        self.assertIn('speech_input_unavailable = (processor_kind == "stt" and not fatal) or live_speech_failure', source)
        self.assertIn('speech_output_unavailable = (processor_kind == "tts" and not fatal) or live_speech_failure', source)
        self.assertNotIn("cartesia_tts_service", source)
        self.assertNotIn("cartesia_stt_service", source)

    def test_bridge_uses_vercel_automation_bypass_header_when_configured(self):
        with patch.dict(os.environ, {"VERCEL_AUTOMATION_BYPASS_SECRET": "b" * 32}):
            headers = _bridge_headers(
                TENANT_A,
                "a" * 64,
                f"counseldesk_tenant_{TENANT_A}=v2.abc.def.ghi",
            )
        self.assertEqual(headers["x-vercel-protection-bypass"], "b" * 32)
        self.assertIn("Bearer ", headers["Authorization"])
        self.assertEqual(headers["Cookie"], f"counseldesk_tenant_{TENANT_A}=v2.abc.def.ghi")

    def test_bridge_does_not_require_bypass_secret_in_local_development(self):
        with patch.dict(os.environ, {"VERCEL_AUTOMATION_BYPASS_SECRET": ""}):
            headers = _bridge_headers(TENANT_A, "a" * 64, "")
        self.assertNotIn("x-vercel-protection-bypass", headers)

    def test_python_signing_key_matches_node_hkdf_for_dashboard_voice_tokens(self):
        with patch.dict(os.environ, {"PLATFORM_JWT_SIGNING_SECRET": "a" * 64}):
            self.assertEqual(
                _tenant_signing_secret(TENANT_A),
                "065941f110e9f3982e5bd6952d647bf8c0f67b037d55294309ba9e9521aba119",
            )

    def test_voice_token_is_bound_to_its_firm_and_voice_mode(self):
        with patch.dict(os.environ, {"PLATFORM_JWT_SIGNING_SECRET": "a" * 64}):
            key = _tenant_signing_secret(TENANT_A)
            token = jwt.encode(
                {
                    "tenantId": TENANT_A,
                    "purpose": "voice",
                    "voiceOutputMode": "cartesia",
                    "tenantConnection": "v2.abc.def.ghi",
                    "iat": int(time.time()),
                    "exp": int(time.time()) + 90,
                },
                key,
                algorithm="HS256",
            )
            self.assertEqual(_voice_claims_from_token(token, TENANT_A), ("native", "v2.abc.def.ghi"))
            # Existing firm connections may still use legacy V1 cookies; accept them during rotation.
            legacy_connection = "v1.abc.def.ghi"
            legacy_token = jwt.encode(
                {
                    "tenantId": TENANT_A,
                    "purpose": "voice",
                    "voiceOutputMode": "native",
                    "tenantConnection": legacy_connection,
                    "iat": int(time.time()),
                    "exp": int(time.time()) + 90,
                },
                key,
                algorithm="HS256",
            )
            self.assertEqual(_voice_claims_from_token(legacy_token, TENANT_A), ("native", legacy_connection))
            self.assertIsNone(_voice_claims_from_token(token, TENANT_B))
            self.assertIsNone(_voice_claims_from_token("not-a-token", TENANT_A))
            invalid_connection = jwt.encode(
                {
                    "tenantId": TENANT_A,
                    "purpose": "voice",
                    "voiceOutputMode": "native",
                    "tenantConnection": "plaintext-secret",
                    "iat": int(time.time()),
                    "exp": int(time.time()) + 90,
                },
                key,
                algorithm="HS256",
            )
            self.assertIsNone(_voice_claims_from_token(invalid_connection, TENANT_A))
            unsupported_version = jwt.encode(
                {
                    "tenantId": TENANT_A,
                    "purpose": "voice",
                    "voiceOutputMode": "native",
                    "tenantConnection": "v3.abc.def.ghi",
                    "iat": int(time.time()),
                    "exp": int(time.time()) + 90,
                },
                key,
                algorithm="HS256",
            )
            self.assertIsNone(_voice_claims_from_token(unsupported_version, TENANT_A))

    def test_firm_provider_credentials_are_returned_only_in_the_agent_config_object(self):
        row = {
            "id": TENANT_A,
            "name": "Northstar Legal",
            "business_type": "law_firm",
            "timezone": "America/New_York",
            "receptionist_config": {
                "firm_name": "Northstar Legal",
                "cartesia": {"voice_id": "voice-northstar"},
            },
            "provider_credentials": {
                "gemini_api_key": "gemini-private-test",
                "cartesia_api_key": "cartesia-private-test",
                "calcom_api_key": "calcom-private-test",
            },
        }
        normalized = normalize_company_row(row, TENANT_A)
        self.assertEqual(normalized["provider_credentials"]["gemini_api_key"], "gemini-private-test")
        self.assertEqual(normalized["provider_credentials"]["cartesia_api_key"], "cartesia-private-test")
        self.assertEqual(normalized["provider_credentials"]["calcom_api_key"], "calcom-private-test")
        with self.assertRaises(TenantConfigError):
            normalize_company_row(row, TENANT_B)

    def test_concurrent_voice_sessions_keep_bridge_context_isolated(self):
        async def read_context(tenant_id: str, key: str):
            context_token = set_bridge_context(
                tenant_id,
                key,
                "https://counseldesk.example",
                "counseldesk_tenant_" + tenant_id + "=v1.abc.def.ghi",
            )
            try:
                await asyncio.sleep(0)
                return _bridge_settings()
            finally:
                reset_bridge_context(context_token)

        async def run():
            return await asyncio.gather(
                read_context(TENANT_A, "a" * 64),
                read_context(TENANT_B, "b" * 64),
            )

        first, second = asyncio.run(run())
        self.assertEqual(first, (TENANT_A, "a" * 64, "https://counseldesk.example", "counseldesk_tenant_" + TENANT_A + "=v1.abc.def.ghi"))
        self.assertEqual(second, (TENANT_B, "b" * 64, "https://counseldesk.example", "counseldesk_tenant_" + TENANT_B + "=v1.abc.def.ghi"))

    def test_expired_approval_notifies_browser_and_cleans_pending_state(self):
        class FakeRtvi:
            def __init__(self):
                self.messages = []

            async def send_server_message(self, message):
                self.messages.append(message)

        async def run():
            gate = ApprovalGate()
            rtvi = FakeRtvi()
            approved = await gate.request(
                rtvi,
                "book_initial_consultation",
                {"start": "2026-06-01T13:00:00Z"},
                timeout_seconds=0.001,
            )
            return gate, rtvi, approved

        gate, rtvi, approved = asyncio.run(run())
        self.assertFalse(approved)
        self.assertEqual(rtvi.messages[0]["type"], "repair.approval.request")
        self.assertEqual(rtvi.messages[1]["type"], "repair.approval.expired")
        self.assertEqual(rtvi.messages[0]["approvalId"], rtvi.messages[1]["approvalId"])
        self.assertEqual(gate.pending, {})
        self.assertFalse(gate.answer(rtvi.messages[1]["approvalId"], True))

    def test_finish_call_requires_closure_question_caller_confirmation_and_goodbye(self):
        messages = [
            {"role": "assistant", "content": "Is there anything else I can help you with today?"},
            {"role": "user", "content": "No, that's all. Thank you."},
            {"role": "assistant", "content": "Thank you for calling. Goodbye and take care."},
        ]
        self.assertTrue(_finish_call_is_authorized(messages))

    def test_finish_call_rejects_a_caller_who_has_not_confirmed_they_are_done(self):
        messages = [
            {"role": "assistant", "content": "Is there anything else I can help you with today?"},
            {"role": "user", "content": "Actually, I have another question."},
            {"role": "assistant", "content": "Thank you for calling. Goodbye."},
        ]
        self.assertFalse(_finish_call_is_authorized(messages))

    def test_finish_call_rejects_stale_closure_question_before_an_unrelated_question(self):
        messages = [
            {"role": "assistant", "content": "Is there anything else I can help you with today?"},
            {"role": "user", "content": "Yes, I have another question."},
            {"role": "assistant", "content": "What email address should I use?"},
            {"role": "user", "content": "No, thank you."},
            {"role": "assistant", "content": "Thank you for calling. Goodbye."},
        ]
        self.assertFalse(_finish_call_is_authorized(messages))

    def test_finish_call_rejects_a_goodbye_without_a_closure_question(self):
        messages = [
            {"role": "user", "content": "No, that's all."},
            {"role": "assistant", "content": "Thank you for calling. Goodbye."},
        ]
        self.assertFalse(_finish_call_is_authorized(messages))

    def test_finish_call_rejects_confirmation_without_an_assistant_goodbye(self):
        messages = [
            {"role": "assistant", "content": "Is there anything else I can help you with today?"},
            {"role": "user", "content": "No, that's all."},
            {"role": "assistant", "content": "Okay."},
        ]
        self.assertFalse(_finish_call_is_authorized(messages))

    def test_booking_status_normalizes_case_and_supports_awaiting_host(self):
        self.assertEqual(_booking_status("ACCEPTED"), "accepted")
        self.assertEqual(_booking_status("PENDING"), "pending")
        self.assertEqual(_booking_status("AWAITING_HOST"), "awaiting_host")
        self.assertEqual(_booking_status("CANCELLED"), "cancelled")
        self.assertEqual(_booking_status("unknown-provider-state"), "unknown")

    def test_shared_asgi_app_exposes_root_and_deployment_websocket_paths(self):
        paths = {
            getattr(route, "path", None)
            for route in APP.routes
            if route.__class__.__name__ == "APIWebSocketRoute"
        }
        self.assertIn("/", paths)
        self.assertIn("/api/voice", paths)
        http_paths = {
            getattr(route, "path", None)
            for route in APP.routes
            if route.__class__.__name__ == "APIRoute"
        }
        self.assertIn("/", http_paths)
        self.assertIn("/health", http_paths)
        self.assertIn("/api/voice", http_paths)
        self.assertIn("/api/voice/health", http_paths)



    def test_websocket_lifecycle_diagnostics_distinguish_peer_disconnect_from_server_close(self):
        class FakeWebSocket:
            def __init__(self):
                self.receive_message = {"type": "websocket.disconnect", "code": 1006}
                self.sent = []

            async def _receive(self):
                return self.receive_message

            async def _send(self, message):
                self.sent.append(message)

        async def run():
            socket = FakeWebSocket()
            _instrument_websocket_lifecycle(socket)
            peer = await socket._receive()
            await socket._send({"type": "websocket.close", "code": 1011})
            return socket, peer

        with self.assertLogs("voice.transport", level="WARNING") as captured:
            socket, peer = asyncio.run(run())
        self.assertEqual(peer["code"], 1006)
        self.assertEqual(socket.sent[0]["code"], 1011)
        logs = "\n".join(captured.output)
        self.assertIn("WebSocket peer disconnected (close_code=1006", logs)
        self.assertIn("WebSocket server sent close (close_code=1011", logs)



    def test_text_only_voice_test_uses_authenticated_receptionist_pipeline_without_media_io(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        endpoint = source.split("async def websocket_endpoint(", 1)[1].split(
            "\n\nif __name__",
            1,
        )[0]
        session = source.split("async def _run_session(", 1)[1].split(
            "\n\n@APP.websocket",
            1,
        )[0]
        self.assertIn('text_only = websocket.query_params.get("text_only") == "1"', endpoint)
        self.assertIn("text_only=text_only", endpoint)
        self.assertIn("voice_claims = _voice_claims_from_token(token, tenant_id)", endpoint)
        self.assertIn("audio_in_enabled=not text_only", session)
        self.assertIn("audio_out_enabled=not text_only", session)
        self.assertIn("pipeline_processors = [transport.input()]", session)
        self.assertIn("observers=[audio_ingress_observer, pipeline_diagnostics_observer]", session)
        self.assertNotIn("VoiceAudioIngressDiagnosticsProcessor", source)
        self.assertNotIn("VoicePipelineDiagnosticsProcessor", source)
        self.assertIn("if not text_only:", session)
        self.assertIn("pipeline_processors.append(stt)", session)
        self.assertIn("pipeline_processors.extend([tts_sentence_batcher, tts])", session)
        self.assertIn("Text-only pipeline excludes speech recognition and speech synthesis services", session)
        self.assertIn('"provider": "disabled" if text_only', session)
        self.assertIn('"state": "not_required" if text_only', session)
        self.assertIn("context.add_message({\"role\": \"assistant\", \"content\": greeting})", session)
        self.assertIn('"type": "repair.text.mode.ready"', session)
        self.assertIn("get_open_consultation_slots", source)
        self.assertIn("repair.approval.response", session)
        self.assertIn("schemas = schemas[:1]", session)
        self.assertIn('if text_only', session)
        self.assertIn('"registeredTools": (', session)
        self.assertIn('on_client_ready"', session)
        self.assertIn("repair.text.mode.ready", session)

    def test_stt_failure_diagnostics_capture_audio_ingress_and_turn_lifecycle_without_pii(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        session = source.split("async def _run_session(", 1)[1].split(
            "\n\n@APP.websocket",
            1,
        )[0]
        self.assertIn("for provider_service, provider_code, provider_label in stt_provider_services:", session)
        self.assertIn('@service.event_handler("on_connected")', session)
        self.assertIn('@service.event_handler("on_disconnected")', session)
        self.assertIn('@service.event_handler("on_connection_error")', session)
        self.assertIn('stt_provider_services: list[tuple[Any, str, str]] = [(llm, "gemini", "gemini_live")]', session)
        self.assertIn('stt_provider_services = [(stt, "gemini", "gemini")] if stt is not None else []', session)
        self.assertIn('if not use_live_voice and not text_only:', session)
        self.assertIn('stt = create_gemini_stt_service()', session)
        self.assertIn('"provider": "disabled" if text_only else "gemini"', session)
        self.assertNotIn("cartesia_stt_service", session)
        self.assertNotIn("repair.stt.failover", session)
        self.assertIn("audio_ingress_metrics.snapshot()", session)
        self.assertIn("class VoiceAudioIngressObserver(BaseObserver)", source)
        observer = source.split("class VoiceAudioIngressObserver", 1)[1].split(
            "class VoicePipelineDiagnosticsObserver", 1
        )[0]
        self.assertIn("async def on_push_frame", observer)
        self.assertIn("isinstance(data.frame, InputAudioRawFrame)", observer)
        self.assertIn("except Exception as exc", observer)
        self.assertNotIn("frame.audio.decode", observer)
        self.assertNotIn("transcript,", observer)
        self.assertNotIn("VoiceAudioIngressDiagnosticsProcessor", source)


    def test_text_only_caller_input_is_queued_as_a_real_user_context_frame(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        session = source.split("async def _run_session(", 1)[1].split(
            "\n\n@APP.websocket",
            1,
        )[0]
        input_handler = session.split('if message.type == "repair.text.input":', 1)[1].split(
            'if message.type == "repair.text.smoke.step.started":',
            1,
        )[0]
        self.assertIn("LLMMessagesAppendFrame(", input_handler)
        self.assertIn('messages=[{"role": "user", "content": text}]', input_handler)
        self.assertIn("run_llm=True", input_handler)
        self.assertIn("await worker.queue_frames", input_handler)
        self.assertIn('"repair.text.input.accepted"', input_handler)
        self.assertIn("text_only=text_only", session)
        self.assertIn("user_params=(", session)
        self.assertIn("_live_voice_user_aggregator_params()", session)
        self.assertIn("realtime_service_mode=use_live_voice", session)
        self.assertIn("Gemini Live caller speech detected by local VAD", session)
        self.assertIn('else _voice_user_aggregator_params("native", text_only=text_only)', session)

    def test_voice_runtime_registers_redacted_pipeline_and_completion_diagnostics(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        session = source.split("async def _run_session(", 1)[1].split(
            "\n\n@APP.websocket",
            1,
        )[0]
        self.assertIn('@worker.event_handler("on_pipeline_error")', session)
        self.assertIn('@llm.event_handler("on_completion_timeout")', session)
        self.assertIn("VoicePipelineDiagnosticsObserver(BaseObserver)", source)
        self.assertIn("VoiceAudioIngressObserver(BaseObserver)", source)
        self.assertIn("observers=[audio_ingress_observer, pipeline_diagnostics_observer]", session)
        self.assertNotIn("VoicePipelineDiagnosticsProcessor", source)
        self.assertNotIn("VoiceAudioIngressDiagnosticsProcessor", source)
        self.assertIn("remaining_events = diagnostic_journal.snapshot(clear=True)", session)
        self.assertIn("await record_voice_diagnostics(remaining_events)", session)
        self.assertIn("if remaining_events:", session)
        self.assertIn('"VOICE_DIAGNOSTIC %s"', source)
        self.assertIn('"llm_context_dispatched"', source)
        self.assertIn("self._record_event(", source)
        self.assertIn("isinstance(data.frame, LLMTextFrame)", source)
        self.assertIn('on_llm_text=observe_assistant_text', session)
        self.assertIn('on_llm_usage=observe_llm_usage', session)
        self.assertIn('usage_totals["response_count"]', session)
        self.assertNotIn('llm_recovery_state["assistant_response_started"] = True', source.split('@assistant_aggregator.event_handler("on_assistant_turn_started")', 1)[1].split('@assistant_aggregator.event_handler("on_assistant_turn_stopped")', 1)[0])
        self.assertNotIn('diagnostics_logger.info("Caller transcript:', source)

    def test_llm_text_observer_marks_real_generated_text_not_generation_start(self):
        output_started = {"value": False}

        def mark_output_started():
            output_started["value"] = True

        observer = VoicePipelineDiagnosticsObserver(lambda *_args, **_kwargs: None, mark_output_started)
        self.assertIsInstance(observer, BaseObserver)
        self.assertNotIsInstance(observer, FrameProcessor)

        empty = LLMTextFrame(text="   ")
        empty_pushed = FramePushed(
            source=None,
            destination=None,
            frame=empty,
            direction=FrameDirection.DOWNSTREAM,
            timestamp=1,
        )
        asyncio.run(observer.on_push_frame(empty_pushed))
        self.assertFalse(output_started["value"])

        generated = LLMTextFrame(text="Hello, how can I help?")
        generated_pushed = FramePushed(
            source=None,
            destination=None,
            frame=generated,
            direction=FrameDirection.DOWNSTREAM,
            timestamp=2,
        )
        asyncio.run(observer.on_push_frame(generated_pushed))
        self.assertTrue(output_started["value"])

    def test_llm_text_observer_ignores_upstream_and_contains_callback_errors(self):
        observer = VoicePipelineDiagnosticsObserver(
            lambda *_args, **_kwargs: None,
            lambda: (_ for _ in ()).throw(RuntimeError("synthetic observer failure")),
        )
        pushed = FramePushed(
            source=None,
            destination=None,
            frame=LLMTextFrame(text="hello"),
            direction=FrameDirection.UPSTREAM,
            timestamp=1,
        )
        asyncio.run(observer.on_push_frame(pushed))

    def test_booking_tool_accepts_e164_callback_and_passes_verified_slot_to_calcom(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        booking = source.split("async def create_booking(params: FunctionCallParams)", 1)[1].split(
            "async def reschedule_booking", 1
        )[0]
        schemas = source.split('name="book_initial_consultation"', 1)[1].split(
            'name="reschedule_consultation"', 1
        )[0]
        self.assertIn('"prospective_client_phone"', schemas)
        self.assertIn('_clean_phone(params.arguments.get("prospective_client_phone"), params.arguments.get("prospective_client_phone_country"))', booking)
        self.assertIn('"prospective_client_phone_country"', schemas)
        self.assertIn('start=slot[0]', booking)
        self.assertIn('phone_number=phone', booking)
        self.assertIn('"attendeePhone": phone', booking)
        self.assertIn('re.fullmatch(r"\\+[1-9]\\d{7,14}"', source)

    def test_empty_speech_recognition_turn_prompts_the_caller_to_repeat_without_closing_session(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        handler = source.split('@user_aggregator.event_handler("on_user_turn_stopped")', 1)[1].split(
            '@assistant_aggregator.event_handler("on_assistant_turn_started")',
            1,
        )[0]
        self.assertIn('"type": "repair.transcription.empty"', handler)
        self.assertIn('if not text_only and not session_diagnostics["empty_turn_prompt_sent"]:', handler)
        self.assertIn('session_diagnostics["empty_turn_prompt_sent"] = True', handler)
        self.assertIn("I'm sorry, I didn't catch that. Could you please repeat?", handler)
        self.assertNotIn("await websocket.close", handler)


    def test_live_voice_defaults_to_free_tier_gemini_4_live_without_paid_interactions(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        self.assertIn('llm_model = "models/gemini-4-live"', source)
        self.assertIn("GeminiLiveLLMService(", source)
        self.assertNotIn("_create_live_interaction_credentials", source)
        self.assertNotIn("interactions.create(", source)
        self.assertNotIn("auth_tokens.create(", source)
        self.assertIn("vad=GeminiVADParams(disabled=True)", source)
        self.assertNotIn("thinking=", source.split('llm_model = "models/gemini-4-live"', 1)[1].split(
            "else:", 1
        )[0])

    def test_startup_pcm_prebuffer_is_bounded_ordered_and_injected_as_audio_frames(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        handler = source.split('if message.type == "repair.audio.prebuffer.chunk":', 1)[1].split(
            'if message.type == "repair.text.input":', 1
        )[0]
        self.assertIn("base64.b64decode(encoded_audio, validate=True)", handler)
        self.assertIn("sequence != expected_sequence", handler)
        self.assertIn("sequence >= 100", handler)
        self.assertIn("len(encoded_audio) > 6_000", handler)
        self.assertIn("len(audio_bytes) > 4_800", handler)
        self.assertIn("InputAudioRawFrame(audio=audio_bytes, sample_rate=16_000, num_channels=1)", handler)
        self.assertIn('worker.queue_frames([', handler)
        self.assertIn('message.type == "repair.audio.prebuffer.finished"', handler)

    def test_live_voice_keeps_all_tools_and_only_requires_browser_approval_for_mutations(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        for tool in (
            "open_consultation_slots",
            "book_initial_consultation",
            "reschedule_consultation",
            "cancel_consultation",
            "request_human_transfer",
            "finish_call",
        ):
            self.assertIn(f'name="{tool}"', source)
        booking = source.split("async def create_booking(params: FunctionCallParams)", 1)[1].split(
            "async def reschedule_booking", 1
        )[0]
        reschedule = source.split("async def reschedule_booking", 1)[1].split(
            "async def cancel_booking", 1
        )[0]
        cancellation = source.split("async def cancel_booking", 1)[1].split(
            "async def request_human_transfer", 1
        )[0]
        self.assertIn("latest_caller_confirmed_booking()", booking)
        self.assertNotIn("gate.request(", booking)
        self.assertIn("gate.request(", reschedule)
        self.assertIn("gate.request(", cancellation)
        self.assertIn('gate.answer(message.data.get("approvalId")', source)
        self.assertIn("no browser/dashboard", source)
        self.assertIn("confirmation is required", source)
        self.assertIn("audio_in_enabled=not text_only", source)
        self.assertIn("audio_out_enabled=not text_only", source)

    def test_initial_consultation_confirmation_requires_an_affirmative_after_a_booking_question(self):
        self.assertTrue(_caller_explicitly_confirmed_booking([
            {"role": "assistant", "content": "Please confirm that your appointment is Wednesday at 1 PM Eastern."},
            {"role": "user", "content": "Yes, it is correct."},
        ]))
        self.assertTrue(_caller_explicitly_confirmed_booking([
            {"role": "assistant", "content": "Your appointment is Wednesday at 1 PM Eastern."},
            {"role": "assistant", "content": "Please confirm if this is correct."},
            {"role": "user", "content": "Yes, it is correct."},
        ]))
        self.assertTrue(_caller_explicitly_confirmed_booking([
            {"role": "assistant", "content": "Please confirm if this is correct so I can finalize the booking."},
            {"role": "user", "content": "It's correct."},
        ]))
        self.assertTrue(_caller_explicitly_confirmed_booking([
            {"role": "assistant", "content": "Do you confirm this booking request?"},
            {"role": "user", "content": "I do."},
        ]))
        self.assertTrue(_caller_explicitly_confirmed_booking([
            {"role": "assistant", "content": "Please confirm your consultation booking."},
            {"role": "user", "content": "I agree."},
        ]))
        self.assertFalse(_caller_explicitly_confirmed_booking([
            {"role": "assistant", "content": "I have your callback number as +1 333 444 5555."},
            {"role": "assistant", "content": "Is that correct?"},
            {"role": "user", "content": "Yes, that's correct."},
        ]))
        self.assertFalse(_caller_explicitly_confirmed_booking([
            {"role": "assistant", "content": "Your initial consultation is Wednesday at 1 PM."},
            {"role": "assistant", "content": "Please confirm your phone number."},
            {"role": "user", "content": "I do."},
        ]))
        self.assertFalse(_caller_explicitly_confirmed_booking([
            {"role": "assistant", "content": "I can book your appointment for Wednesday at 1 PM. Please confirm your callback number."},
            {"role": "user", "content": "I do."},
        ]))
        self.assertFalse(_caller_explicitly_confirmed_booking([
            {"role": "assistant", "content": "Is your phone number correct?"},
            {"role": "user", "content": "I do."},
        ]))
        self.assertTrue(_caller_explicitly_confirmed_booking([
            {"role": "assistant", "content": "Would you like me to book this time?"},
            {"role": "user", "content": "Yes, please book it."},
        ]))
        self.assertFalse(_caller_explicitly_confirmed_booking([
            {"role": "assistant", "content": "Would you like me to check the next available consultation?"},
            {"role": "user", "content": "Yes, please."},
        ]))
        self.assertFalse(_caller_explicitly_confirmed_booking([
            {"role": "assistant", "content": "Please confirm this appointment."},
            {"role": "user", "content": "That time works tomorrow."},
        ]))
        self.assertFalse(_caller_explicitly_confirmed_booking([
            {"role": "assistant", "content": "Please confirm this appointment."},
            {"role": "user", "content": "No, do not book it."},
        ]))

    def test_live_opening_greeting_uses_a_real_user_turn_to_trigger_gemini_inference(self):
        greeting = "Thank you for calling Northstar Legal Group. I'm the firm's intake assistant, not an attorney. How may I help you today?"
        request = _opening_greeting_request(greeting)
        self.assertIn("Speak the following opening greeting exactly once", request)
        self.assertTrue(request.endswith(greeting))

        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        session = source.split("async def _run_session(", 1)[1].split(
            "\\n\\n@APP.websocket", 1
        )[0]
        start_handler = session.split('if message.type == "repair.session.start":', 1)[1].split(
            'if message.type == "repair.audio.prebuffer.chunk":', 1
        )[0]
        ready_handler = session.split('@rtvi.event_handler("on_client_ready")', 1)[1].split(
            '@transport.event_handler("on_client_connected")', 1
        )[0]
        for handler in (start_handler, ready_handler):
            self.assertIn('context.add_message({"role": "user", "content": _opening_greeting_request(greeting)})', handler)
            self.assertIn('"opening_greeting_user_turn_queued"', handler)
            self.assertIn("await worker.queue_frames([LLMRunFrame()])", handler)
        self.assertNotIn('"role": "developer"', start_handler)
        self.assertNotIn('"role": "developer"', ready_handler)

    def test_direct_initial_voice_start_also_emits_greeting_completion_signal(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        session = source.split("async def _run_session(", 1)[1].split(
            "\n\n@APP.websocket", 1
        )[0]
        ready = session.split('@rtvi.event_handler("on_client_ready")', 1)[1].split(
            '@transport.event_handler("on_client_connected")', 1
        )[0]
        stopped = session.split('@assistant_aggregator.event_handler("on_assistant_turn_stopped")', 1)[1].split(
            '@rtvi.event_handler("on_client_message")', 1
        )[0]
        self.assertIn('session_diagnostics["call_started"] = True', ready)
        self.assertIn("not resume_requested", stopped)
        self.assertIn("not text_only", stopped)
        self.assertIn('"repair.session.greeting.dispatched"', stopped)

    def test_prewarms_keep_microphone_closed_until_greeting_response_has_finished(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        session = source.split("async def _run_session(", 1)[1].split(
            "\n\n@APP.websocket", 1
        )[0]
        self.assertIn('"greeting_dispatched": False', source)
        self.assertIn('@assistant_aggregator.event_handler("on_assistant_turn_stopped")', session)
        self.assertIn('"repair.session.greeting.dispatched"', session)
        self.assertIn('session_diagnostics.get("call_started")', session)
        self.assertIn('not session_diagnostics.get("greeting_dispatched")', session)

    def test_agent_checks_specific_requested_times_and_logs_preflight_vs_provider_writes(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        self.assertIn("If the caller proposes a specific date/time", source)
        self.assertIn('"booking_preflight_rejected"', source)
        self.assertIn('"booking_provider_create_started"', source)
        self.assertIn('"booking_provider_create_confirmed"', source)
        self.assertIn('"booking_provider_create_rejected"', source)
        booking = source.split("async def create_booking(params: FunctionCallParams)", 1)[1].split(
            "async def reschedule_booking", 1
        )[0]
        self.assertIn('code="booking_caller_confirmation_required"', booking)
        self.assertIn('provider="agent"', booking)
        self.assertIn('provider="calcom"', booking)

    def test_browser_handoff_only_records_staff_followup_and_never_promises_a_callback(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        prompt = source.split("HUMAN HANDOFF AND CALL COMPLETION:", 1)[1]
        self.assertIn("It does not", prompt)
        self.assertIn("notify staff, schedule a callback", prompt)
        self.assertIn("no live transfer, outbound call", prompt)
        self.assertIn("must review it manually and contact the caller if appropriate", prompt)
        self.assertIn('Never say "please hold while I transfer you"', prompt)
        self.assertIn('"I\'ll have someone call you"', prompt)
        self.assertNotIn("I can arrange for a staff member to call you back", prompt)

    def test_voice_runtime_supports_idle_prewarm_and_delays_greeting_until_user_starts(self):
        source = Path(__file__).with_name("main.py").read_text(encoding="utf-8")
        endpoint = source.split("async def websocket_endpoint(", 1)[1].split(
            "\n\nif __name__", 1
        )[0]
        session = source.split("async def _run_session(", 1)[1].split(
            "\n\n@APP.websocket", 1
        )[0]
        start_handler = session.split('if message.type == "repair.session.start":', 1)[1].split(
            'if message.type == "repair.audio.prebuffer.chunk":', 1
        )[0]
        self.assertIn('websocket.query_params.get("prewarm") == "1"', endpoint)
        self.assertIn("prewarm_requested=prewarm_requested", endpoint)
        self.assertIn('if message.type == "repair.session.start":', session)
        self.assertIn('"repair.session.started"', start_handler)
        self.assertIn("session_diagnostics[\"call_started\"] = True", start_handler)
        self.assertIn('"repair.session.prewarm.ready"', session)
        self.assertIn("if prewarm_requested:", session)
        self.assertIn("await worker.queue_frames([LLMRunFrame()])", start_handler)
        self.assertIn("await asyncio.sleep(90)", session)
        self.assertIn('websocket.close(code=1000, reason="Idle voice prewarm expired")', session)
        self.assertIn("no browser/dashboard", source)
        self.assertIn("confirmation is required", source)



if __name__ == "__main__":
    unittest.main()
