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
  assert.match(source, /repair\.session\.prewarm\.ready/);
  assert.match(source, /repair\.session\.start/);
  assert.match(source, /activatePrewarmedSessionRef\.current/);
});

test('opening greeting gate requires both server completion and browser audio playback completion', () => {
  assert.equal(shouldReleaseMicrophoneAfterGreeting(false, false, false), false);
  assert.equal(shouldReleaseMicrophoneAfterGreeting(true, false, false), false);
  assert.equal(shouldReleaseMicrophoneAfterGreeting(false, true, false), false);
  assert.equal(shouldReleaseMicrophoneAfterGreeting(true, true, false), true);
  assert.equal(shouldReleaseMicrophoneAfterGreeting(true, true, true), false);
});

test('prewarmed microphone capture starts only after opening greeting is dispatched and played', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  assert.match(source, /repair\.session\.greeting\.dispatched/);
  assert.match(source, /prewarmGreetingPlaybackStopped/);
  assert.match(source, /shouldReleaseMicrophoneAfterGreeting\(/);
  assert.match(source, /maybeStartMicrophoneAfterGreeting/);
  const activationStart = source.indexOf('activatePrewarmedSessionRef.current = async');
  const activationEnd = source.indexOf('const sendStartupPrebufferChunks', activationStart);
  assert.ok(activationStart >= 0 && activationEnd > activationStart);
  const activation = source.slice(activationStart, activationEnd);
  assert.match(activation, /repair\.session\.start/);
  assert.doesNotMatch(activation, /new VoiceAudioPrebuffer/);
  assert.doesNotMatch(activation, /flushStartupPrebuffer\(\)/);
});

test('all initial voice starts, including direct non-prewarmed fallback, wait for the greeting before microphone capture', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  assert.match(source, /const greetingGateRequired = !selectedTextOnly && !resumeSession/);
  assert.match(source, /if \(greetingGateRequired && !prewarmGreetingMicReleased\) return/);
  assert.match(source, /if \(greetingGateRequired && !prewarmSession\)/);
  assert.match(source, /repair\.session\.greeting\.dispatched/);
  assert.match(source, /onBotStoppedSpeaking: \(\) =>/);
});

test('booking failures explain whether the agent stopped before Cal.com or Cal.com rejected the POST', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  assert.match(source, /calendar_required_hidden_field/);
  assert.match(source, /bookingErrorCode === 'booking_caller_confirmation_required'/);
  assert.match(source, /Nothing was sent to Cal\.com/);
  assert.match(source, /Cal\.com rejected the booking details/);
  assert.match(source, /booking result is not confirmed/i);
});

test('idle prewarm sessions automatically reconnect before the next voice-test click', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  assert.match(source, /prewarmRetryTimerRef/);
  assert.match(source, /prewarmRetryCountRef\.current < 2/);
  assert.match(source, /idle-prewarm-refresh-scheduled/);
  assert.match(source, /idle-prewarm-proactive-refresh/);
  assert.match(source, /\}, 65_000\)/);
  assert.match(source, /clearPrewarmRefreshTimer/);
  assert.match(source, /void start\(\{ prewarm: true \}\)/);
  assert.match(source, /shouldRewarmAfterCallRef/);
});

test('call-end signal disables caller microphone and disconnects after farewell playback', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  const callEndStart = source.indexOf("if (message.type === 'repair.call.end')");
  const callEndEnd = source.indexOf("if (message.type === 'repair.escalation.requested')", callEndStart);
  assert.ok(callEndStart >= 0 && callEndEnd > callEndStart);
  const callEnd = source.slice(callEndStart, callEndEnd);
  assert.match(callEnd, /browserMediaManager\.enableMic\(false\)/);
  assert.match(callEnd, /goodbyeJustFinished/);
  assert.match(callEnd, /lastBotStoppedSpeakingAtRef/);
  assert.match(callEnd, /\}, 8_000\)/);
  const stoppedStart = source.indexOf('onBotStoppedSpeaking: () =>');
  const stoppedEnd = source.indexOf('onServerMessage: (data: unknown) =>', stoppedStart);
  const stopped = source.slice(stoppedStart, stoppedEnd);
  assert.match(stopped, /if \(intentionalEnd\)[\s\S]*?stop\(\)/);
  assert.doesNotMatch(stopped, /3500/);
});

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

test('microphone ingress recovery retries without requiring a transport disconnect', () => {
  assert.equal(MAX_INGRESS_MIC_RECOVERY_ATTEMPTS, 3);
  assert.equal(getNextIngressMicRecoveryAttempt(0), 1);
  assert.equal(getNextIngressMicRecoveryAttempt(1), 2);
  assert.equal(getNextIngressMicRecoveryAttempt(2), 3);
  assert.equal(getNextIngressMicRecoveryAttempt(3), null);
  assert.equal(getNextIngressMicRecoveryAttempt(-1), null);
  assert.equal(getNextIngressMicRecoveryAttempt(1.5), null);
});

test('exhausted microphone ingress recovery preserves the current WebSocket session', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  const start = source.indexOf('restartMicrophoneForIngressStall = () => {');
  const end = source.indexOf('scheduleMicrophoneRecovery = () => {', start);
  assert.ok(start >= 0 && end > start, 'The microphone ingress recovery handler must exist.');
  const handler = source.slice(start, end);
  assert.match(handler, /microphone-recovery-exhausted-session-preserved/);
  assert.doesNotMatch(handler, /client\.disconnect\(/);
  assert.match(source, /Retry microphone/);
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


test('does not tear down a live socket for a fatal-flagged transport hint', () => {
  const result = getVoiceErrorDetails({ data: { error: 'Bearer secret-token websocket error', fatal: true } });
  assert.equal(result.kind, 'transport');
  assert.equal(result.fatal, false);
  assert.doesNotMatch(result.message, /secret-token/);
});

test('preserves fatality for a real unclassified runtime failure', () => {
  const result = getVoiceErrorDetails({ data: { error: 'internal runtime invariant failure', fatal: true } });
  assert.equal(result.fatal, true);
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

test('a fatal-flagged transport ErrorFrame does not tear down a live browser call', () => {
  const result = getVoiceErrorDetails({ data: { error: 'provider connection closed', fatal: true } });
  assert.equal(result.fatal, false);
  assert.equal(result.retryable, true);
  assert.equal(result.kind, 'transport');
  assert.match(result.message, /active browser call is being kept open/i);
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


test('voice startup captures caller speech before auth and replays it through the Vercel Pipecat socket', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  const start = source.split('async function start(')[1]?.split('\n  function stop()')[0] ?? '';
  const bufferIndex = start.indexOf('new VoiceAudioPrebuffer');
  const tokenIndex = start.indexOf('const tokenData = await getVoiceToken');
  assert.ok(bufferIndex >= 0 && tokenIndex > bufferIndex);
  assert.match(source, /new WavMediaManager\(512, 16_000\)/);
  assert.match(source, /client\.initDevices\(\)/);
  assert.match(source, /repair\.audio\.prebuffer\.chunk/);
  assert.match(source, /repair\.audio\.prebuffer\.finished/);
  assert.match(source, /await flushStartupPrebuffer\(\)/);
  assert.doesNotMatch(source, /GeminiLiveWebRTCClient|interactions\/|tool_bridge/);
  assert.doesNotMatch(source, /speechSynthesis|SpeechSynthesisUtterance/);
});

test('pre-connection microphone buffer is bounded and emits ordered 16 kHz PCM16 chunks', () => {
  const source = readFileSync(new URL('./voice-audio-prebuffer.ts', import.meta.url), 'utf8');
  assert.match(source, /getUserMedia/);
  assert.match(source, /maxBufferSeconds/);
  assert.match(source, /captureSpeech/);
  assert.match(source, /trailingSilenceSamples/);
  assert.match(source, /drainPcm16Chunks\(targetSampleRate = 16_000, chunkDurationMs = 100\)/);
  assert.match(source, /view\.setInt16\(i \* 2, Math\.round\(pcmValue\), true\)/);
  assert.match(source, /samplesPerChunk/);
});
