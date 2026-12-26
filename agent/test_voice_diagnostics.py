"""Tests for privacy-safe voice provider and audio ingress diagnostics."""

import unittest
from types import SimpleNamespace

from voice_diagnostics import VoiceAudioIngressMetrics, classify_voice_provider_error


class VoiceDiagnosticsTests(unittest.TestCase):
    def test_provider_errors_map_to_safe_stable_codes(self):
        cases = {
            "HTTP 401 unauthorized": "provider_auth_rejected",
            "HTTP 429 quota exceeded": "provider_rate_limited",
            "read timed out": "provider_timeout",
            "websocket connection reset": "provider_network_error",
            "invalid request: unsupported model": "provider_invalid_request",
            "opaque provider payload": "provider_error",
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
        })


if __name__ == "__main__":
    unittest.main()
