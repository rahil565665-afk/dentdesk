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
    _caller_explicitly_confirmed_booking, _opening_greeting, _claim_client_ready,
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

    def test_¶»§q«^