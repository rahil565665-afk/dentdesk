import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createTransportReadyMessageQueue } from './voice-session.js';
import { test } from 'node:test';

import {
  buildVoiceResumeMessages,
  getMicrophoneRecoveryDelayMs,
  getNextIngressMicRecoveryAttempt,
  shouldReleaseMicrophoneAfterGreeting,
  MAX_INGRESS_MIC_RECOVERY_ATTEMPTS,
  chooseMicrophoneDeviceId,
  getVoiceTokenRefreshDelayMs,
  shouldRetryVoiceTokenRefresh,
  VOICE_TOKEN_REFRESH_BEFORE_EXPIRY_MS,
  VOICE_TOKEN_REFRESH_RETRY_MS,
  MICROPHONE_RECOVERY_DELAYS_MS,
  getVoiceAuthorizationError,
  getVoiceConnectError,
  getVoiceErrorDetails,
  hasVoiceHeartbeatExpired,
  shouldRecoverFromHeartbeatTimeout,
  VOICE_ACTIVITY_GRACE_MS,
  isFreshVoiceHeartbeatAck,
  MAX_AUTOMATIC_VOICE_RECOVERIES,
  VOICE_HEARTBEAT_INTERVAL_MS,
  VOICE_HEARTBEAT_TIMEOUT_MS,
  VOICE_RESPONSE_WARNING_MS,
  shouldReportUnexpectedDisconnect,
  shouldRecoverFromFatalVoiceError,
} from './voice-session.js';

test('voice tester warms the real Python route and preconnects an idle browser session', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  assert.match(source, /fetch\('\/api\/voice'/);
  assert.doesNotMatch(source, /fetch\('\/api\/voice\/health'/);
  assert.match(source, /makeWebSocketUrl\(agentUrl: string, tenantId: string, resume = false, textOnly = false, prewarm = false\)/);
  assert.match(source, /start\(\{ prewarm: true \}\)/);
  assert.match(source, /re¶»§q«^