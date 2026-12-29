"""Tests for privacy-safe voice provider and audio ingress diagnostics."""

import unittest
from types import SimpleNamespace

from voice_diagnostics import (
    AudioIngressWatchdog,
    VoiceAudioIngressMetrics,
    VoiceDiagnosticJournal,
    classify_voice_provider_error,
    classify_voice_processor_kind,
    is_cartesia_error_recoverable_by_fallback,
    should_recover_gemini_llm_error,
)


class VoiceDiagnosticsTests(unittest.TestCase):
    def test_cartesia_primary_failures_are_recoverable_when_gemini_fallback_exists(self):
        self.assertTrue(
            is_cartesia_error_recoverable_by_fallback(
                "cartesia",
                "CartesiaTurnsSTTService",
                False,
                stt_fallback_available=True,
                tts_fallback_available=True,
            )
        )
        self.assertTrue(
            is_cartesia_error_recoverable_by_fallback(
                "cartesia",
                "CartesiaTTSService",
                False,
                stt_fallback_available=False,
                tts_fallback_available=True,
            )
        )

    def test_cartesia_error_is_not_marked_recoverable_without_its_fallback(self):
        self.assertFalse(
            is_cartesia_error_recoverable_by_fallback(
                "cartesia",
                "CartesiaTurnsSTTService",
                False,
                stt_fallback_available=False,
                tts_fallback_available=True,
            )
        )
        self.assertFalse(
            is_cartesia_error_recoverable_by_fallback(
                "cartesia",
                "CartesiaTTSService",
                False,
                stt_fallback_available=True,
                tts_fallback_available=False,
            )
        )

    def test_fatal_and_non_cartesia_errors_are_never_hidden_as_fallback_recoverable(self):
        self.assertFalse(
            is_cartesia_error_recoverable_by_fallback(
                "cartesia",
                "CartesiaTTSService",
                True,
                stt_fallback_available=True,
                tts_fallback_available=True,
            )
        )
        self.assertFalse(
            is_cartesia_error_recoverable_by_fallback(
                "gemini",
                "GoogleLLMService",
                False,
                stt_fallback_available=True,
                tts_fallback_available=True,
            )
        )

    def test_processor_kind_classification_distinguishes_llm_stt_tts_and_switchers(self):
        class GoogleLLMService:
            pass

        class GeminiSTTService:
            pass

        class GeminiTTSService:
            pass

        class ServiceSwitcher:
            pass

        llm = GoogleLLMService()
        stt_service = GeminiSTTService()
        tts_service = GeminiTTSService()
        stt_switcher = ServiceSwitcher()
        tts_switcher = ServiceSwitcher()

        classify = lambda processor: classify_voice_processor_kind(
            processor,
            llm_processor=llm,
            stt_switcher=stt_switcher,
            tts_switcher=tts_switcher,
        )
        self.assertEqual(classify(llm), "llm")
        self.assertEqual(classify(stt_service), "stt")
        self.assertEqual(classify(tts_service), "tts")
        self.assertEqual(classify(stt_switcher), "stt")
        self.assertEqual(classify(tts_switcher), "tts")

    def test_only_actual_gemini_llm_errors_may_retry_a_generation(self):
        class GoogleLLMService:
            pass

        class GeminiSTTService:
            pass

        class GeminiTTSService:
            pass

        class ServiceSwitcher:
            pass

        llm = GoogleLLMService()
        self.assertTrue(should_recover_gemini_llm_error(llm, llm, False))
        self.assertFalse(should_recover_gemini_llm_error(GeminiSTTService(), llm, False))
        self.assertFalse(should_recover_gemini_llm_error(GeminiTTSService(), llm, False))
        self.assertFalse(should_recover_gemini_llm_error(ServiceSwitcher(), llm, False))
        self.assertFalse(should_recover_gemini_llm_error(llm, llm, True))

    def test_gemini_tts_errors_are_not_misclassified_as_cartesia_fallback(self):
        self.assertFalse(
            is_cartesia_error_recoverable_by_fallback(
                "gemini",
                "ServiceSwitcher",
                False,
                stt_fallback_available=True,
                tts_fallback_available=True,
                processor_kind="tts",
            )
        )
        self.assertTrue(
            is_cartesia_error_recoverable_by_fallback(
                "cartesia",
                "ServiceSwitcher",
                False,
                stt_fallback_available=True,
                tts_fallback_available=True,
                processor_kind="tts",
            )
        )

    def test_provider_errors_map_to_safe_stable_codes(self):
        cases = {
            "HTTP 401 unauthorized": "provider_auth_rejected",
            "HTTP 429 quota exceeded": "provider_rate_limited",
            "read timed out": "provider_timeout",
            "websocket connection reset": "provider_network_error",
            "invalid request: unsupported model": "provider_invalid_request",
            "opaque provider payload": "provider_error",
            "HTTP 503 service unavailable": "provider_temporarily_unavailable",
            "Google API overloaded": "provider_temporarily_unavailable",
        }
        for raw, expected in cases.items():
            with self.subTest(raw=expected):
                self.assertEqual(classify_voice_provider_error(raw), expected)

    def test_error_classifier_does_not_return_raw_provider_payload(self):
        raw = "401 unauthorized key=super-secret-token caller@example.com"
        result = classify_voice_provider_error(raw)
        self.assertEqual(result, "provider_auth_rejected")
        self.assertNotIn("super-secret-token", result)
        self.assertNotIn("caller@example.com", result)

    def test_audio_ingress_metrics_count_frame_metadata_without_retaining_audio(self):
        metrics = VoiceAudioIngressMetrics()
        first = SimpleNamespace(audio=b"\x01\x02\x03\x04", sample_rate=16000, num_channels=1)
        empty = SimpleNamespace(audio=b"", sample_rate=16000, num_channels=1)
        metrics.record(first, now=10.0)
        metrics.record(empty, now=10.25)
        result = metrics.snapshot(now=10.5)
        self.assertEqual(result, {
            "audio_frame_count": 2,
            "nonempty_audio_frame_count": 1,
            "empty_audio_frame_count": 1,
            "audio_byte_count": 4,
            "audio_sample_rate": 16000,
            "audio_channels": 1,
            "last_audio_age_ms": 250,
            "pcm_peak_sample": 1027,
            "pcm_rms": 811.76,
        })
        self.assertFalse(hasattr(metrics, "audio"))
        self.assertFalse(hasattr(metrics, "pcm"))
        self.assertFalse(hasattr(metrics, "frames"))

    def test_audio_ingress_reports_no_frames_without_fabricating_sample_metadata(self):
        metrics = VoiceAudioIngressMetrics()
        self.assertEqual(metrics.snapshot(now=11.0), {
            "audio_frame_count": 0,
            "nonempty_audio_frame_count": 0,
            "empty_audio_frame_count": 0,
            "audio_byte_count": 0,
            "audio_sample_rate": None,
            "audio_channels": None,
            "last_audio_age_ms": None,
            "pcm_peak_sample": 0,
            "pcm_rms": None,
        })

    def test_audio_ingress_detects_zero_pcm_even_when_frames_are_nonempty(self):
        metrics = VoiceAudioIngressMetrics()
        metrics.record(SimpleNamespace(audio=b"\x00\x00" * 320, sample_rate=16000, num_channels=1))
        snapshot = metrics.snapshot(now=1.0)
        self.assertEqual(snapshot["nonempty_audio_frame_count"], 1)
        self.assertEqual(snapshot["pcm_peak_sample"], 0)
        self.assertEqual(snapshot["pcm_rms"], 0.0)


    def test_audio_ingress_watchdog_distinguishes_silence_from_missing_frames_and_recovers(self):
        watchdog = AudioIngressWatchdog(
            stalled_after_ms=12_000,
            recovered_below_ms=2_000,
            repeat_after_ms=20_000,
        )
        self.assertIsNone(watchdog.update(0, now_ms=1_000))
        self.assertIsNone(watchdog.update(11_999, now_ms=2_000))
        self.assertEqual(watchdog.update(12_000, now_ms=3_000), "stalled")
        self.assertIsNone(watchdog.update(18_000, now_ms=5_000))
        self.assertIsNone(watchdog.update(25_000, now_ms=22_999))
        self.assertEqual(watchdog.update(32_000, now_ms=23_000), "stalled")
        self.assertIsNone(watchdog.update(4_000, now_ms=24_000))
        self.assertEqual(watchdog.update(1_000, now_ms=25_000), "restored")
        self.assertIsNone(watchdog.update(0, now_ms=26_000))

    def test_default_audio_ingress_watchdog_detects_and_retries_stalls_quickly(self):
        watchdog = AudioIngressWatchdog()
        self.assertIsNone(watchdog.update(5_999, now_ms=1_000))
        self.assertEqual(watchdog.update(6_000, now_ms=2_000), "stalled")
        self.assertIsNone(watchdog.update(6_000, now_ms=7_999))
        self.assertEqual(watchdog.update(6_000, now_ms=8_000), "stalled")
        self.assertEqual(watchdog.update(1_000, now_ms=8_500), "restored")

    def test_audio_ingress_watchdog_flags_a_track_that_never_delivers_its_first_frame(self):
        watchdog = AudioIngressWatchdog(stalled_after_ms=12_000)
        self.assertEqual(watchdog.update(None, now_ms=1_000), "stalled")
        self.assertIsNone(watchdog.update(None, now_ms=2_000))
        self.assertEqual(watchdog.update(0, now_ms=3_000), "restored")

    def test_diagnostic_journal_keeps_only_allowlisted_content_free_metadata(self):
        journal = VoiceDiagnosticJournal("0123456789abcdef", max_events=2)
        accepted = journal.record(
            "text_input_received",
            severity="info",
            code="input_received",
            provider="gemini",
            processor="LLMService",
            fatal=False,
            duration_ms=120,
            count=1,
            char_count=24,
            mode="cartesia",
            text_only=True,
        )
        self.assertIsNotNone(accepted)
        self.assertEqual(accepted["sessionId"], "0123456789abcdef")
        self.assertEqual(accepted["stage"], "text_input_received")
        self.assertEqual(accepted["provider"], "gemini")
        self.assertEqual(accepted["charCount"], 24)
        self.assertNotIn("text", accepted)
        self.assertNotIn("content", accepted)
        self.assertIsNone(journal.record("caller transcript: please help me", char_count=100))
        redacted = journal.record("pipeline_error", code="raw provider error with secret")
        self.assertIsNotNone(redacted)
        self.assertNotIn("code", redacted)
        journal.record("llm_context_dispatched", count=1)
        journal.record("assistant_response_started")
        snapshot = journal.snapshot()
        self.assertEqual(len(snapshot), 2)
        self.assertEqual(snapshot[0]["stage"], "llm_context_dispatched")
        snapshot[0]["stage"] = "mutated"
        self.assertEqual(journal.snapshot()[0]["stage"], "llm_context_dispatched")


    def test_tts_provider_failover_is_a_supported_content_free_session_event(self):
        journal = VoiceDiagnosticJournal("0123456789abcdef")
        event = journal.record(
            "tts_provider_failover",
            severity="warning",
            code="cartesia_zero_audio",
            provider="gemini",
            processor="ServiceSwitcher",
            count=2,
        )
        self.assertIsNotNone(event)
        self.assertEqual(event["stage"], "tts_provider_failover")
        self.assertEqual(event["provider"], "gemini")
        self.assertEqual(event["code"], "cartesia_zero_audio")
        self.assertNotIn("text", event)
        self.assertNotIn("transcript", event)

    def test_stt_provider_failover_is_a_supported_content_free_session_event(self):
        journal = VoiceDiagnosticJournal("0123456789abcdef")
        event = journal.record(
            "stt_provider_failover",
            severity="warning",
            code="provider_rate_limited",
            provider="gemini",
            processor="ServiceSwitcher",
            count=12,
        )
        self.assertIsNotNone(event)
        self.assertEqual(event["stage"], "stt_provider_failover")
        self.assertEqual(event["provider"], "gemini")
        self.assertEqual(event["code"], "provider_rate_limited")
        self.assertNotIn("transcript", event)

    def test_calendar_rejection_is_a_supported_content_free_session_event(self):
        journal = VoiceDiagnosticJournal("c933bee78de63453")
        event = journal.record(
            "calendar_request_rejected",
            severity="error",
            code="start_format_invalid",
            provider="calcom",
            duration_ms=0,
            mode="cartesia",
            text_only=True,
        )
        self.assertIsNotNone(event)
        self.assertEqual(event["stage"], "calendar_request_rejected")
        self.assertEqual(event["code"], "start_format_invalid")
        self.assertNotIn("start", event)
        self.assertNotIn("end", event)
        self.assertNotIn("arguments", event)

    def test_client_and_provider_lifecycle_diagnostics_are_allowlisted_and_drainable(self):
        journal = VoiceDiagnosticJournal("0123456789abcdef")
        client = journal.record(
            "client_runtime_error",
            severity="error",
            code="cartesia_provider_error",
            provider="cartesia",
            processor="BrowserVoiceClient",
            fatal=True,
            duration_ms=61_000,
            count=2,
            mode="cartesia",
            text_only=False,
        )
        tts = journal.record(
            "tts_provider_disconnected",
            severity="warning",
            code="tts_disconnected",
            provider="cartesia",
            mode="cartesia",
            text_only=False,
        )
        self.assertIsNotNone(client)
        self.assertIsNotNone(tts)
        self.assertEqual(client["stage"], "client_runtime_error")
        self.assertEqual(client["durationMs"], 61_000)
        self.assertEqual(client["count"], 2)
        self.assertNotIn("transcript", client)
        drained = journal.snapshot(clear=True)
        self.assertEqual(len(drained), 2)
        self.assertEqual(journal.snapshot(), [])

    def test_diagnostic_journal_clamps_metadata_and_rejects_unknown_fields(self):
        journal = VoiceDiagnosticJournal("abcdef0123456789")
        event = journal.record(
            "pipeline_error",
            severity="error",
            code="provider_timeout",
            provider="unknown",
            processor="GeminiLLMService",
            fatal=True,
            duration_ms=999999,
            count=999999,
            char_count=999999,
            mode="cartesia",
            text_only=True,
        )
        self.assertEqual(event["severity"], "error")
        self.assertEqual(event["code"], "provider_timeout")
        self.assertNotIn("durationMs", event)
        self.assertNotIn("count", event)
        self.assertNotIn("charCount", event)


if __name__ == "__main__":
    unittest.main()
