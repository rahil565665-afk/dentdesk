import { useEffect, useRef, useState } from 'react';
import { PipecatClient, RTVIEvent } from '@pipecat-ai/client-js';
import { ProtobufFrameSerializer, WebSocketTransport, WavMediaManager } from '@pipecat-ai/websocket-transport';
import { createTextOnlyMediaManager } from './text-only-media-manager.js';
import { api } from './api.js';
import { parseTextTestScript } from './voice-debug.js';
import { AudioLines, Check, CircleStop, Headphones, Mic, MicOff, Phone, ShieldAlert, X } from 'lucide-react';
import type { Company, VoiceStatus } from './types.js';
import {
  buildVoiceResumeMessages,
  createTransportReadyMessageQueue,
  getMicrophoneRecoveryDelayMs,
  getNextIngressMicRecoveryAttempt,
  chooseMicrophoneDeviceId,
  getVoiceTokenRefreshDelayMs,
  VOICE_TOKEN_REFRESH_RETRY_MS,
  getVoiceAuthorizationError,
  getVoiceConnectError,
  getVoiceErrorDetails,
  hasVoiceHeartbeatExpired,
  isFreshVoiceHeartbeatAck,
  MAX_AUTOMATIC_VOICE_RECOVERIES,
  VOICE_HEARTBEAT_INTERVAL_MS,
  VOICE_HEARTBEAT_TIMEOUT_MS,
  VOICE_RESPONSE_WARNING_MS,
  shouldReportUnexpectedDisconnect,
  shouldRecoverFromHeartbeatTimeout,
  shouldRecoverFromFatalVoiceError,
  shouldReleaseMicrophoneAfterGreeting,
  shouldRetryVoiceTokenRefresh,
} from './voice-session.js';
import { getAudioPlaybackFailure } from './voice-audio.js';
import { VoiceAudioPrebuffer } from './voice-audio-prebuffer.js';
import { shouldRenderAssistantOutput } from './voice-transcript.js';

interface Transcript { role: 'assistant' | '¶»§q«^