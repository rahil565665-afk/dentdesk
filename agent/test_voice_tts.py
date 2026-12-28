import asyncio
import unittest
from unittest.mock import AsyncMock, patch

from pipecat.frames.frames import (
    ErrorFrame,
    InterruptionFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    LLMTextFrame,
)
from pipecat.processors.frame_processor import FrameDirection

from voice_tts import (
    GEMINI_TTS_RATE_LIMIT_RETRY_DELAYS_SECONDS,
    GEMINI_TTS_SENTENCE_BATCH_MAX_DELAY_SECONDS,
    GeminiResponseSentenceBatcher,
    RateLimitRetryGeminiTTSService,
    is_retryable_gemini_tts_rate_limit,
    prepare_gemini_tts_browser_fallback,
)


class GeminiVoiceOutputTests(unittest.TestCase):
    def test_only_explicit_throttle_errors_are_retried(self):
        self.assertTrue(is_retryable_gemini_tts_rate_limit("429 RESOURCE_EXHAUSTED"))
        self.assertTrue(is_retryable_gemini_tts_rate_limit("Too many requests"))
        self.assertFalse(is_retryable_gemini_tts_rate_limit("invalid voice name"))
        self.assertFalse(is_retryable_gemini_tts_rate_limit("connection reset"))

    def test_browser_fallback_text_is_bounded_and_empty_text_is_rejected(self):
        self.assertIsNone(prepare_gemini_tts_browser_fallback(None))
        self.assertIsNone(prepare_gemini_tts_browser_fallback("   "))
        self.assertEqual(prepare_gemini_tts_browser_fallback("  Hello caller.  "), "Hello caller.")
        self.assertEqual(len(prepare_gemini_tts_browser_fallback("x" * 9_000) or ""), 8_000)

    def test_tts_quota_retries_are_disabled_and_sentence_batch_window_is_bounded(self):
        self.assertEqual(GEMINI_TTS_RATE_LIMIT_RETRY_DELAYS_SECONDS, ())
        self.assertEqual(GEMINI_TTS_SENTENCE_BATCH_MAX_DELAY_SECONDS, 0.06)
        batcher = GeminiResponseSentenceBatcher()
        self.assertEqual(batcher._max_batch_delay_seconds, GEMINI_TTS_SENTENCE_BATCH_MAX_DELAY_SECONDS)

    def test_two_sentence_reply_is_forwarded_as_one_tts_frame(self):
        async def run():
            batcher = GeminiResponseSentenceBatcher()
            output = []

            async def capture(frame, direction=FrameDirection.DOWNSTREAM):
                output.append(frame)

            batcher.push_frame = capture
            await batcher.process_frame(LLMFullResponseStartFrame(), FrameDirection.DOWNSTREAM)
            await batcher.process_frame(LLMTextFrame("Hello there. "), FrameDirection.DOWNSTREAM)
            await batcher.process_frame(LLMTextFrame("I can help with that."), FrameDirection.DOWNSTREAM)
            await batcher.process_frame(LLMFullResponseEndFrame(), FrameDirection.DOWNSTREAM)
            return output

        output = asyncio.run(run())
        spoken = [frame.text for frame in output if isinstance(frame, LLMTextFrame)]
        self.assertEqual(spoken, ["Hello there. I can help with that."])

    def test_single_completed_sentence_flushes_at_the_hard_latency_cap(self):
        async def run():
            batcher = GeminiResponseSentenceBatcher(max_batch_delay_seconds=0.2)
            output = []

            async def capture(frame, direction=FrameDirection.DOWNSTREAM):
                output.append(frame)

            batcher.push_frame = capture
            await batcher.process_frame(LLMFullResponseStartFrame(), FrameDirection.DOWNSTREAM)
            await batcher.process_frame(LLMTextFrame("What is your name?"), FrameDirection.DOWNSTREAM)
            await asyncio.wait_for(asyncio.sleep(0.3), timeout=0.5)
            spoken = [frame.text for frame in output if isinstance(frame, LLMTextFrame)]
            return spoken

        spoken = asyncio.run(run())
        self.assertEqual(spoken, ["What is your name?"])

    def test_second_sentence_inside_coalescing_window_joins_the_first(self):
        async def run():
            batcher = GeminiResponseSentenceBatcher(max_batch_delay_seconds=0.2)
            output = []

            async def capture(frame, direction=FrameDirection.DOWNSTREAM):
                output.append(frame)

            batcher.push_frame = capture
            await batcher.process_frame(LLMFullResponseStartFrame(), FrameDirection.DOWNSTREAM)
            await batcher.process_frame(LLMTextFrame("Hello there. "), FrameDirection.DOWNSTREAM)
            await asyncio.sleep(0.05)
            await batcher.process_frame(LLMTextFrame("I can help with that."), FrameDirection.DOWNSTREAM)
            await asyncio.sleep(0.25)
            return output

        output = asyncio.run(run())
        spoken = [frame.text for frame in output if isinstance(frame, LLMTextFrame)]
        self.assertEqual(spoken, ["Hello there. I can help with that."])

    def test_mid_word_text_is_not_flushed_just_because_the_stream_pauses(self):
        async def run():
            batcher = GeminiResponseSentenceBatcher(max_batch_delay_seconds=0.1)
            output = []

            async def capture(frame, direction=FrameDirection.DOWNSTREAM):
                output.append(frame)

            batcher.push_frame = capture
            await batcher.process_frame(LLMFullResponseStartFrame(), FrameDirection.DOWNSTREAM)
            await batcher.process_frame(LLMTextFrame("The caller is asking about"), FrameDirection.DOWNSTREAM)
            await asyncio.sleep(0.16)
            return [frame.text for frame in output if isinstance(frame, LLMTextFrame)]

        spoken = asyncio.run(run())
        self.assertEqual(spoken, [])

    def test_flush_of_completed_sentence_does_not_include_partial_next_sentence(self):
        async def run():
            batcher = GeminiResponseSentenceBatcher(max_batch_delay_seconds=0.1)
            output = []

            async def capture(frame, direction=FrameDirection.DOWNSTREAM):
                output.append(frame)

            batcher.push_frame = capture
            await batcher.process_frame(LLMFullResponseStartFrame(), FrameDirection.DOWNSTREAM)
            await batcher.process_frame(LLMTextFrame("Hello there. "), FrameDirection.DOWNSTREAM)
            await asyncio.sleep(0.02)
            await batcher.process_frame(LLMTextFrame("Next"), FrameDirection.DOWNSTREAM)
            await asyncio.sleep(0.16)
            return [frame.text for frame in output if isinstance(frame, LLMTextFrame)]

        spoken = asyncio.run(run())
        self.assertEqual(spoken, ["Hello there."])

    def test_interruption_cancels_a_scheduled_single_sentence_flush(self):
        async def run():
            batcher = GeminiResponseSentenceBatcher()
            output = []

            async def capture(frame, direction=FrameDirection.DOWNSTREAM):
                output.append(frame)

            batcher.push_frame = capture
            await batcher.process_frame(LLMFullResponseStartFrame(), FrameDirection.DOWNSTREAM)
            await batcher.process_frame(LLMTextFrame("Please hold that thought."), FrameDirection.DOWNSTREAM)
            await batcher.process_frame(InterruptionFrame(), FrameDirection.DOWNSTREAM)
            await asyncio.sleep(GEMINI_TTS_SENTENCE_BATCH_MAX_DELAY_SECONDS * 1.5)
            return output

        output = asyncio.run(run())
        spoken = [frame.text for frame in output if isinstance(frame, LLMTextFrame)]
        self.assertEqual(spoken, [])

    def test_one_sentence_reply_is_flushed_without_waiting_for_another(self):
        async def run():
            batcher = GeminiResponseSentenceBatcher()
            output = []

            async def capture(frame, direction=FrameDirection.DOWNSTREAM):
                output.append(frame)

            batcher.push_frame = capture
            await batcher.process_frame(LLMFullResponseStartFrame(), FrameDirection.DOWNSTREAM)
            await batcher.process_frame(LLMTextFrame("What is your name?"), FrameDirection.DOWNSTREAM)
            await batcher.process_frame(LLMFullResponseEndFrame(), FrameDirection.DOWNSTREAM)
            return output

        output = asyncio.run(run())
        spoken = [frame.text for frame in output if isinstance(frame, LLMTextFrame)]
        self.assertEqual(spoken, ["What is your name?"])

    def test_interruption_discards_unsent_sentence_tail(self):
        async def run():
            batcher = GeminiResponseSentenceBatcher()
            output = []

            async def capture(frame, direction=FrameDirection.DOWNSTREAM):
                output.append(frame)

            batcher.push_frame = capture
            await batcher.process_frame(LLMFullResponseStartFrame(), FrameDirection.DOWNSTREAM)
            await batcher.process_frame(LLMTextFrame("I was about to say something"), FrameDirection.DOWNSTREAM)
            await batcher.process_frame(InterruptionFrame(), FrameDirection.DOWNSTREAM)
            return output

        output = asyncio.run(run())
        spoken = [frame.text for frame in output if isinstance(frame, LLMTextFrame)]
        self.assertEqual(spoken, [])


    def test_rate_limit_error_is_reported_after_bounded_retries(self):
        async def run():
            service = RateLimitRetryGeminiTTSService(api_key="test-only")
            errors = []

            @service.event_handler("on_connection_error")
            async def capture_provider_error(_service, error):
                errors.append(error)

            async def fake_run_tts(_self, text, context_id):
                yield ErrorFrame(error="429 RESOURCE_EXHAUSTED", fatal=False)

            with patch("voice_tts.GeminiTTSService.run_tts", new=fake_run_tts), patch(
                "voice_tts.asyncio.sleep", new=AsyncMock()
            ):
                frames = [frame async for frame in service.run_tts("Hello.", "context-1")]
            await asyncio.sleep(0)  # Pipecat dispatches event callbacks as tasks.

            self.assertEqual(len(frames), 1)
            self.assertIsInstance(frames[0], ErrorFrame)
            self.assertEqual(errors, ["429 RESOURCE_EXHAUSTED"])

        asyncio.run(run())

    def test_non_rate_limit_tts_error_is_reported_without_retry(self):
        async def run():
            service = RateLimitRetryGeminiTTSService(api_key="test-only")
            errors = []

            @service.event_handler("on_connection_error")
            async def capture_provider_error(_service, error):
                errors.append(error)

            async def fake_run_tts(_self, text, context_id):
                yield ErrorFrame(error="TTS service unavailable", fatal=False)

            with patch("voice_tts.GeminiTTSService.run_tts", new=fake_run_tts), patch(
                "voice_tts.asyncio.sleep", new=AsyncMock()
            ) as sleep:
                frames = [frame async for frame in service.run_tts("Hello.", "context-2")]
            await asyncio.sleep(0)  # Pipecat dispatches event callbacks as tasks.

            self.assertEqual(len(frames), 1)
            self.assertIsInstance(frames[0], ErrorFrame)
            self.assertEqual(errors, ["TTS service unavailable"])
            sleep.assert_not_awaited()

        asyncio.run(run())


if __name__ == "__main__":
    unittest.main()


class GoogleQuotaDiagnosticTests(unittest.TestCase):
    def test_extracts_exact_daily_quota_and_retry_hint_from_google_error(self):
        from voice_diagnostics import extract_google_quota_diagnostics

        error = (
            "429 RESOURCE_EXHAUSTED. "
            "{'error': {'code': 429, 'status': 'RESOURCE_EXHAUSTED', 'details': ["
            "{'@type': 'type.googleapis.com/google.rpc.QuotaFailure', 'violations': ["
            "{'quotaMetric': 'generativelanguage.googleapis.com/generate_requests_per_day', "
            "'quotaId': 'GenerateRequestsPerDayPerProjectPerModel', 'quotaValue': '100', "
            "'quotaDimensions': {'model': 'gemini-3.8-flash-lite-tts', 'location': 'global', 'project': 'private-project'}}]}, "
            "{'@type': 'type.googleapis.com/google.rpc.RetryInfo', 'retryDelay': '46815s'}]}}"
        )
        result = extract_google_quota_diagnostics(error, model="gemini-3.8-flash-lite-tts")
        self.assertEqual(result["quotaDimension"], "requests_per_day")
        self.assertEqual(result["quotaMetric"], "generativelanguage.googleapis.com/generate_requests_per_day")
        self.assertEqual(result["quotaId"], "GenerateRequestsPerDayPerProjectPerModel")
        self.assertEqual(result["quotaValue"], "100")
        self.assertEqual(result["retryAfterSeconds"], 46815)
        self.assertEqual(result["quotaDimensions"]["location"], "global")
        self.assertNotIn("project", result["quotaDimensions"])

    def test_classifies_minute_token_quota(self):
        from voice_diagnostics import extract_google_quota_diagnostics

        error = {
            "error": {
                "code": 429,
                "details": [{
                    "@type": "type.googleapis.com/google.rpc.QuotaFailure",
                    "violations": [{
                        "quotaMetric": "aiplatform.googleapis.com/input_tokens_per_minute",
                        "quotaId": "InputTokensPerMinutePerProjectPerModel",
                        "quotaDimensions": {"model": "gemini-3.8-live"},
                    }],
                }],
            }
        }
        result = extract_google_quota_diagnostics(error)
        self.assertEqual(result["quotaDimension"], "tokens_per_minute")
        self.assertEqual(result["httpStatus"], 429)

    def test_extracts_sdk_details_and_retry_after_header_without_logging_payload(self):
        from types import SimpleNamespace
        from voice_diagnostics import extract_google_quota_diagnostics

        error = SimpleNamespace(
            code=429,
            details={
                "error": {
                    "code": 429,
                    "status": "RESOURCE_EXHAUSTED",
                    "details": [{
                        "@type": "type.googleapis.com/google.rpc.QuotaFailure",
                        "violations": [{
                            "quotaMetric": "generativelanguage.googleapis.com/generate_requests",
                            "quotaId": "GenerateRequestsPerDayPerProjectPerModel",
                            "quotaValue": "100",
                            "quotaDimensions": {"model": "gemini-3.8-live", "location": "global"},
                        }],
                    }],
                }
            },
            response=SimpleNamespace(
                headers={"Retry-After": "46815"},
                text="",
                status_code=429,
            ),
        )
        result = extract_google_quota_diagnostics(error)
        self.assertEqual(result["quotaDimension"], "requests_per_day")
        self.assertEqual(result["quotaId"], "GenerateRequestsPerDayPerProjectPerModel")
        self.assertEqual(result["retryAfterSeconds"], 46815)
        self.assertEqual(result["httpStatus"], 429)

    def test_unknown_429_is_marked_unknown_not_guessed(self):
        from voice_diagnostics import extract_google_quota_diagnostics

        result = extract_google_quota_diagnostics("429 RESOURCE_EXHAUSTED")
        self.assertEqual(result["quotaDimension"], "unknown")
        self.assertFalse(result["quotaMetadataAvailable"])

    def test_diagnostic_journal_stores_content_free_audio_usage_totals(self):
        from voice_diagnostics import VoiceDiagnosticJournal

        journal = VoiceDiagnosticJournal("test-session")
        event = journal.record(
            "provider_usage",
            severity="info",
            provider="gemini",
            count=4,
            usage_metadata={
                "prompt_tokens": 2_000,
                "completion_tokens": 250,
                "total_tokens": 2_250,
                "input_audio_tokens": 1_600,
                "output_audio_tokens": 180,
                "unapproved_field": "caller transcript must not be stored",
            },
        )
        self.assertEqual(event["inputTokens"], 2_000)
        self.assertEqual(event["outputTokens"], 250)
        self.assertEqual(event["totalTokens"], 2_250)
        self.assertEqual(event["inputAudioTokens"], 1_600)
        self.assertEqual(event["outputAudioTokens"], 180)
        self.assertNotIn("unapproved_field", event)
    def test_diagnostic_journal_keeps_only_allowlisted_quota_fields(self):
        from voice_diagnostics import VoiceDiagnosticJournal

        journal = VoiceDiagnosticJournal("test-session")
        event = journal.record(
            "provider_quota_exceeded",
            severity="error",
            code="provider_rate_limited",
            provider="gemini",
            quota_metadata={
                "quotaDimension": "requests_per_minute",
                "quotaMetric": "aiplatform.googleapis.com/requests_per_minute",
                "quotaId": "GenerateRequestsPerMinute",
                "quotaValue": "10",
                "retryAfterSeconds": 60,
                "httpStatus": 429,
                "model": "gemini-3.8-live",
                "quotaDimensions": {"model": "gemini-3.8-live", "project": "do-not-store"},
            },
        )
        self.assertIsNotNone(event)
        self.assertEqual(event["quotaDimension"], "requests_per_minute")
        self.assertNotIn("project", event["quotaDimensions"])
        journal.discard(event)
        self.assertEqual(journal.snapshot(), [])
