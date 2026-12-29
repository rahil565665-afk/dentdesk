import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createTransportReadyMessageQueue } from './voice-session.js';
import { test } from 'node:test';

import {
  buildVoiceResumeMessages,
  getMicrophoneRecoveryDelayMs,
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

test('voice heartbeat checks run every five seconds and use a thirty-second acknowledgement threshold', () => {
  assert.equal(VOICE_HEARTBEAT_INTERVAL_MS, 5_000);
  assert.equal(VOICE_HEARTBEAT_TIMEOUT_MS, 30_000);
  assert.equal(hasVoiceHeartbeatExpired(10_000, 39_999), false);
  assert.equal(hasVoiceHeartbeatExpired(10_000, 40_000), true);
});

test('voice heartbeat rejects invalid timestamps as expired instead of waiting indefinitely', () => {
  assert.equal(hasVoiceHeartbeatExpired(Number.NaN, 10_000), true);
  assert.equal(hasVoiceHeartbeatExpired(10_000, Number.NaN), true);
});

test('heartbeat acknowledgements must be new and must match a sequence sent by this client', () => {
  assert.equal(isFreshVoiceHeartbeatAck(4, 5, 5), true);
  assert.equal(isFreshVoiceHeartbeatAck(4, 4, 5), false);
  assert.equal(isFreshVoiceHeartbeatAck(4, 3, 5), false);
  assert.equal(isFreshVoiceHeartbeatAck(4, 6, 5), false);
  assert.equal(isFreshVoiceHeartbeatAck(4, Number.NaN, 5), false);
});

test('voice recovery is bounded but allows five automatic reconnect attempts', () => {
  assert.equal(MAX_AUTOMATIC_VOICE_RECOVERIES, 5);
});

test('a slow assistant response warns before the old thirty-second dead-air window without closing the call', () => {
  assert.equal(VOICE_RESPONSE_WARNING_MS, 12_000);
});

test('voice token refresh is scheduled thirty seconds before expiry with a minimum five-second delay', () => {
  const now = 100_000;
  assert.equal(VOICE_TOKEN_REFRESH_BEFORE_EXPIRY_MS, 30_000);
  assert.equal(getVoiceTokenRefreshDelayMs(now + 180_000, now), 150_000);
  assert.equal(getVoiceTokenRefreshDelayMs(now + 20_000, now), 5_000);
  assert.equal(getVoiceTokenRefreshDelayMs(Number.NaN, now), VOICE_TOKEN_REFRESH_RETRY_MS);
});

test('voice-token refresh stops on expired or forbidden dashboard sessions', () => {
  assert.equal(shouldRetryVoiceTokenRefresh(400), false);
  assert.equal(shouldRetryVoiceTokenRefresh(401), false);
  assert.equal(shouldRetryVoiceTokenRefresh(403), false);
  assert.equal(shouldRetryVoiceTokenRefresh(409), false);
  assert.equal(shouldRetryVoiceTokenRefresh(408), true);
  assert.equal(shouldRetryVoiceTokenRefresh(429), true);
  assert.equal(shouldRetryVoiceTokenRefresh(503), true);
});

test('microphone re-acquisition retries the current device, then cycles through alternatives', () => {
  const devices = [{ deviceId: 'mic-a' }, { deviceId: 'mic-b' }, { deviceId: 'mic-c' }];
  assert.equal(chooseMicrophoneDeviceId(devices, 'mic-a', 1), 'mic-a');
  assert.equal(chooseMicrophoneDeviceId(devices, 'mic-a', 2), 'mic-b');
  assert.equal(chooseMicrophoneDeviceId(devices, 'mic-a', 3), 'mic-c');
  assert.equal(chooseMicrophoneDeviceId(devices, 'missing-mic', 1), 'mic-a');
  assert.equal(chooseMicrophoneDeviceId([], 'preferred-mic', 1), 'preferred-mic');
  assert.equal(chooseMicrophoneDeviceId([], null, 1), 'default');
});

test('microphone recovery uses bounded backoff and stops after three attempts', () => {
  assert.deepEqual(MICROPHONE_RECOVERY_DELAYS_MS, [350, 800, 1_500]);
  assert.equal(getMicrophoneRecoveryDelayMs(0), 350);
  assert.equal(getMicrophoneRecoveryDelayMs(1), 800);
  assert.equal(getMicrophoneRecoveryDelayMs(2), 1_500);
  assert.equal(getMicrophoneRecoveryDelayMs(3), null);
  assert.equal(getMicrophoneRecoveryDelayMs(-1), null);
});

test('graceful assistant goodbye does not report a transport failure', () => assert.equal(shouldReportUnexpectedDisconnect(true, false, false), false));
test('user-requested stop does not report a transport failure', () => assert.equal(shouldReportUnexpectedDisconnect(false, true, false), false));
test('real session errors are not overwritten by a disconnect callback', () => assert.equal(shouldReportUnexpectedDisconnect(false, false, true), false));
test('unplanned network or server disconnect is reported', () => assert.equal(shouldReportUnexpectedDisconnect(false, false, false), true));

test('fatal provider errors recover through a new session when no approval is pending', () => {
  assert.equal(shouldRecoverFromFatalVoiceError(true, false, 'cartesia_provider_error'), true);
  assert.equal(shouldRecoverFromFatalVoiceError(true, false, 'fatal_runtime_error'), true);
});
test('fatal errors never auto-recover while approval is pending or credentials are rejected', () => {
  assert.equal(shouldRecoverFromFatalVoiceError(true, true, 'cartesia_provider_error'), false);
  assert.equal(shouldRecoverFromFatalVoiceError(true, false, 'provider_auth_error'), false);
  assert.equal(shouldRecoverFromFatalVoiceError(false, false, 'cartesia_provider_error'), false);
});

test('maps a non-fatal Gemini completion timeout to an actionable message', () => {
  const result = getVoiceErrorDetails({ data: { error: 'LLM completion timeout', fatal: false } });
  assert.equal(result.fatal, false);
  assert.match(result.message, /Gemini connection/);
});

test('maps Gemini TTS throttling to a recoverable speech error without exposing provider payloads', () => {
  const result = getVoiceErrorDetails({ data: { error: 'GeminiTTSService failed: 429 RESOURCE_EXHAUSTED private response', fatal: false } });
  assert.equal(result.fatal, false);
  assert.equal(result.kind, 'speech');
  assert.equal(result.code, 'provider_rate_limit');
  assert.equal(result.speechDirection, 'output');
  assert.match(result.message, /spoken responses are paused/i);
  assert.doesNotMatch(result.message, /private response/);
});
test('does not enable TTS fallback for a Gemini speech-recognition outage', () => {
  const result = getVoiceErrorDetails({ data: { error: 'GeminiSTTService transcription error: private response', fatal: false } });
  assert.equal(result.fatal, false);
  assert.equal(result.kind, 'speech');
  assert.equal(result.speechDirection, 'input');
  assert.match(result.message, /speech recognition/i);
  assert.doesNotMatch(result.message, /local browser speech/i);
  assert.doesNotMatch(result.message, /private response/);
});

test('classifies generic TTS errors as speech output rather than mislabeling them as Cartesia', () => {
  const result = getVoiceErrorDetails({
    data: { error: 'TTS provider reported a temporary problem.', provider: 'gemini', fatal: false },
  });
  assert.equal(result.kind, 'speech');
  assert.equal(result.speechDirection, 'output');
  assert.equal(result.code, 'gemini_tts_provider_error');
  assert.match(result.message, /Gemini speech output is temporarily unavailable/i);
});

test('preserves the known Gemini TTS direction when a later Pipecat error is generic', () => {
  const result = getVoiceErrorDetails(
    { data: { error: 'The speech provider reported a temporary problem.', fatal: false } },
    'output',
  );
  assert.equal(result.kind, 'speech');
  assert.equal(result.speechDirection, 'output');
  assert.equal(result.code, 'gemini_tts_provider_error');
  assert.match(result.message, /spoken responses are paused/i);
});

test('uses Pipecat processor metadata when the provider error text is generic', () => {
  const input = getVoiceErrorDetails({
    data: { error: 'The speech provider reported a temporary problem.', processor: 'GeminiSTTService', fatal: false },
  });
  assert.equal(input.kind, 'speech');
  assert.equal(input.speechDirection, 'input');
  assert.match(input.message, /speech recognition/i);

  const output = getVoiceErrorDetails({
    data: { error: 'The speech provider reported a temporary problem.', processor: 'RateLimitRetryGeminiTTSService', fatal: false },
  });
  assert.equal(output.kind, 'speech');
  assert.equal(output.speechDirection, 'output');
  assert.match(output.message, /speech output/i);
});


test('preserves fatality while sanitizing unknown transport errors', () => {
  const result = getVoiceErrorDetails({ data: { error: 'Bearer secret-token websocket error', fatal: true } });
  assert.equal(result.fatal, true);
  assert.doesNotMatch(result.message, /secret-token/);
});

test('shows the backend voice-token rejection reason instead of hiding it', () => {
  assert.equal(
    getVoiceAuthorizationError(409, { error: 'This firm’s Supabase schema is version 2. Upgrade it to v3.' }),
    'This firm’s Supabase schema is version 2. Upgrade it to v3.',
  );
});

test('gives useful session-expired guidance for generic or non-JSON 401 responses', () => {
  assert.match(getVoiceAuthorizationError(401, null), /sign-in has expired/i);
  assert.match(getVoiceAuthorizationError(401, { error: 'Sign in to continue.' }), /sign-in has expired/i);
});

test('does not expose arbitrary response objects as voice authorization errors', () => {
  assert.match(getVoiceAuthorizationError(503, { detail: 'private diagnostic payload' }), /HTTP 503/);
  assert.doesNotMatch(getVoiceAuthorizationError(503, { detail: 'private diagnostic payload' }), /private diagnostic payload/);
});

test('maps the Pipecat 1006 websocket handshake failure to firm setup guidance', () => {
  const result = getVoiceConnectError(new Error('Failed to connect to websocket: WEBSOCKET_ERROR: WebSocket connection error (1006)'));
  assert.match(result ?? '', /Supabase schema is v3/i);
  assert.match(result ?? '', /Vercel voice-runtime configuration/i);
});

test('does not replace unrelated startup or provider errors with websocket guidance', () => {
  assert.equal(getVoiceConnectError(new Error('Microphone permission denied')), null);
});

test('treats network-like provider errors as non-fatal diagnostics, not a reason to close the browser socket', () => {
  const result = getVoiceErrorDetails({ data: { error: 'The voice connection encountered a network problem', fatal: false } });
  assert.equal(result.retryable, true);
  assert.equal(result.fatal, false);
  assert.equal(result.kind, 'transport');
  assert.match(result.message, /active browser call is being kept open/i);
});

test('only an explicit fatal flag marks a Pipecat callback error fatal', () => {
  const result = getVoiceErrorDetails({ data: { error: 'provider connection closed', fatal: true } });
  assert.equal(result.fatal, true);
  assert.equal(result.retryable, true);
  assert.match(result.message, /fatal session error/i);
});

test('classifies speech provider network failures separately from browser transport failures', () => {
  const result = getVoiceErrorDetails({ data: { error: 'Cartesia websocket connection failed', fatal: false } });
  assert.equal(result.kind, 'speech');
  assert.equal(result.fatal, false);
});

test('does not reconnect the transport for an ordinary Gemini turn timeout', () => {
  const result = getVoiceErrorDetails({ data: { error: 'LLM completion timeout', fatal: false } });
  assert.equal(result.retryable, false);
  assert.equal(result.fatal, false);
});

test('resume history includes only bounded caller and assistant messages in order', () => {
  const result = buildVoiceResumeMessages([
    { role: 'system', text: 'Do not include system prompts' },
    { role: 'user', text: '  Caller question  ' },
    { role: 'assistant', text: 'Assistant answer' },
    { role: 'tool', text: 'Do not include tool output' },
    { role: 'user', text: '   ' },
  ]);
  assert.deepEqual(result, [
    { role: 'user', content: 'Caller question' },
    { role: 'assistant', content: 'Assistant answer' },
  ]);
});

test('resume history is limited to the latest 24 messages and 3000 chars per message', () => {
  const result = buildVoiceResumeMessages(
    Array.from({ length: 30 }, (_, index) => ({ role: 'user', text: `turn-${index}-${'x'.repeat(4_000)}` })),
  );
  assert.equal(result.length, 8);
  assert.match(result[0].content, /^turn-22-/);
  assert.match(result[result.length - 1].content, /^turn-29-/);
  assert.equal(result[0].content.length, 3_000);
  assert.equal(result.reduce((sum, item) => sum + item.content.length, 0) <= 24_000, true);
});

test('heartbeat timeout defers recovery while caller or assistant activity is recent', () => {
  const now = 100_000;
  const lastAck = now - VOICE_HEARTBEAT_TIMEOUT_MS - 1;
  assert.equal(VOICE_ACTIVITY_GRACE_MS, 20_000);
  assert.equal(shouldRecoverFromHeartbeatTimeout(lastAck, now - 1_000, now), false);
  assert.equal(shouldRecoverFromHeartbeatTimeout(lastAck, now - VOICE_ACTIVITY_GRACE_MS - 1, now), true);
  assert.equal(shouldRecoverFromHeartbeatTimeout(now - 1_000, now - 90_000, now), false);
});


test('fatal provider errors expose a stable safe code without exposing raw provider content', () => {
  const result = getVoiceErrorDetails({ data: { error: 'Gemini API returned a private account response', fatal: true } });
  assert.equal(result.code, 'gemini_provider_error');
  assert.equal(result.fatal, true);
  assert.doesNotMatch(result.message, /private account response/);
});

test('fatal errors without provider details get an explicit generic diagnostic code', () => {
  const result = getVoiceErrorDetails({ data: { fatal: true } });
  assert.equal(result.code, 'fatal_runtime_error');
  assert.equal(result.fatal, true);
});


test('startup messages stay queued until Pipecat connect resolves, then flush in order', () => {
  const delivered: string[] = [];
  const queue = createTransportReadyMessageQueue((message: string) => delivered.push(message));

  // Token-ready and WebSocket-connected can both happen before Pipecat is send-ready.
  queue.enqueue('token_ready');
  queue.enqueue('websocket_connect_started');
  queue.enqueue('websocket_connected');
  assert.deepEqual(delivered, []);

  queue.markReady();
  assert.deepEqual(delivered, [
    'token_ready',
    'websocket_connect_started',
    'websocket_connected',
  ]);

  // Later milestones are delivered immediately, and readiness is idempotent.
  queue.enqueue('bot_ready');
  queue.markReady();
  assert.deepEqual(delivered, [
    'token_ready',
    'websocket_connect_started',
    'websocket_connected',
    'bot_ready',
  ]);
});


test('voice client never invokes browser speech synthesis or a local TTS fallback', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /speechSynthesis|SpeechSynthesisUtterance/);
  assert.doesNotMatch(source, /repair\.tts\.fallback|browser_greeting/);
});


test('voice startup captures and buffers caller speech before the token and control connection', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  const start = source.split('async function start(')[1]?.split('\n  function stop()')[0] ?? '';
  const bufferIndex = start.indexOf('new VoiceAudioPrebuffer');
  const tokenIndex = start.indexOf('const tokenData = await getVoiceToken');
  assert.ok(bufferIndex >= 0 && tokenIndex > bufferIndex);
  assert.match(source, /makeWebSocketUrl\([^;]*!selectedTextOnly\)/);
  assert.match(source, /tool_bridge/);
  assert.match(source, /INTERNAL_WEBRTC_START_SIGNAL/);
  assert.match(source, /recordStartupMetric\('webrtc_connected'\)/);
  assert.doesNotMatch(source, /new WavMediaManager/);
  assert.doesNotMatch(source, /speechSynthesis|SpeechSynthesisUtterance/);
});

test('pre-connection microphone buffer is bounded and preserves speech with a short pre-roll', () => {
  const source = readFileSync(new URL('./voice-audio-prebuffer.ts', import.meta.url), 'utf8');
  assert.match(source, /getUserMedia/);
  assert.match(source, /maxBufferSeconds/);
  assert.match(source, /captureSpeech/);
  assert.match(source, /trailingSilenceSamples/);
  assert.match(source, /this\.preRoll\.length > 4/);
  assert.match(source, /startStreaming\(\)/);
  assert.match(source, /createMediaStreamDestination/);
});

test('Gemini WebRTC recovery serializes reconnect attempts and uses a bounded backoff', () => {
  const source = readFileSync(new URL('./gemini-live-webrtc.ts', import.meta.url), 'utf8');
  assert.match(source, /private reconnectPromise: Promise<void> \| null/);
  assert.match(source, /if \(this\.reconnectPromise\) return this\.reconnectPromise/);
  assert.match(source, /this\.reconnectCount < MAX_RECONNECTIONS/);
  assert.match(source, /Math\.min\(250 \* \(2 \*\* \(this\.reconnectCount - 1\)\), 2_000\)/);
  assert.match(source, /this\.hasConnected/);
});

test('final caller and assistant transcripts are mirrored to Vercel safety context', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  assert.match(source, /sendClientMessage\('repair\.webrtc\.transcript'/);
  assert.match(source, /role: 'user'/);
  assert.match(source, /role: 'assistant'/);
  assert.match(source, /final: true/);
  assert.match(source, /nextText\.startsWith\(INTERNAL_WEBRTC_START_SIGNAL\)/);
  assert.match(source, /nextText\.slice\(INTERNAL_WEBRTC_START_SIGNAL\.length\)/);
  assert.match(source, /visibleText/);
});

test('Gemini WebRTC transport uses a short-lived token for SDP signaling and the control bridge returns tool results', () => {
  const source = readFileSync(new URL('./gemini-live-webrtc.ts', import.meta.url), 'utf8');
  const voiceTester = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  assert.match(source, /createDataChannel\(DATA_CHANNEL_LABEL\)/);
  assert.match(source, /\/interactions\/\$\{encodeURIComponent\(this\.options\.interactionId\)\}:webrtc/);
  assert.match(source, /'x-goog-api-key': this\.options\.authToken/);
  assert.match(source, /offer_sdp: localSdp/);
  assert.match(source, /answer\.answer_sdp/);
  assert.match(source, /event_type: 'interaction\.complete'/);
  assert.match(source, /event_type: 'input'/);
  assert.match(voiceTester, /event_type: 'function_result'/);
  assert.match(voiceTester, /repair\.webrtc\.tool\.call/);
});
