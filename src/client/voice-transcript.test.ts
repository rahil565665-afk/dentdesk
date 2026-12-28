import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { normalizeAssistantOutputText, shouldRenderAssistantOutput } from './voice-transcript.js';

test('normalizes whitespace and case for identical assistant output events', () => {
  assert.equal(normalizeAssistantOutputText('  Thank you, Jacob.  '), 'thank you, jacob.');
  assert.equal(normalizeAssistantOutputText('Thank you,\nJacob.'), 'thank you, jacob.');
});

test('suppresses the same assistant text twice within one response', () => {
  const seen = new Set<string>();
  assert.equal(shouldRenderAssistantOutput(seen, 'Thank you, Jacob.'), true);
  assert.equal(shouldRenderAssistantOutput(seen, '  Thank you,   Jacob. '), false);
});

test('keeps distinct segments and permits the same words in a later response', () => {
  const firstResponse = new Set<string>();
  assert.equal(shouldRenderAssistantOutput(firstResponse, 'Thank you, Jacob.'), true);
  assert.equal(shouldRenderAssistantOutput(firstResponse, 'What is your callback number?'), true);
  const nextResponse = new Set<string>();
  assert.equal(shouldRenderAssistantOutput(nextResponse, 'Thank you, Jacob.'), true);
});

test('ignores empty assistant output', () => {
  assert.equal(shouldRenderAssistantOutput(new Set<string>(), '  '), false);
});

test('voice connection is not gated by microphone permission or the health warm-up', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  assert.match(source, /enableMic:\s*false/);
  assert.match(source, /onConnected:\s*\(\)\s*=>\s*\{/);
  assert.match(source, /client\.enableMic\(true\)/);
  assert.match(source, /const playerWarmup = client\.initDevices\(\)/);
  assert.match(source, /logStartup\('browser-audio-player-ready'\)/);
  assert.match(source, /await client\.connect\(/);
  assert.doesNotMatch(source, /await client\.initDevices\(/);
  assert.doesNotMatch(source, /warmupReady/);
});

test('unexpected disconnects can recover during speaking or processing but never replay pending approval', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  const disconnected = source.split('onDisconnected: () => {')[1]?.split('onBotReady: () => {')[0] ?? '';
  assert.ok(disconnected.length > 0);
  assert.doesNotMatch(disconnected, /voicePhaseRef\.current\s*!==\s*'listening'/);
  assert.match(disconnected, /if\s*\(pendingRef\.current\s*\|\|\s*approvalInFlightRef\.current\)/);
  assert.match(disconnected, /while a calendar action was processing/);
  assert.match(disconnected, /start\(\{\s*resume:\s*true,\s*textOnly:\s*textOnlyRef\.current\s*\}\)/);
});

test('assistant output deduplication resets at each LLM response and suppresses duplicate events', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  assert.match(source, /onBotLlmStarted:\s*\(\)\s*=>\s*\{/);
  assert.match(source, /shouldRenderAssistantOutput\(assistantOutputSeenRef\.current, data\.text\)/);
  assert.match(source, /duplicate-assistant-output-suppressed/);
});

test('fatal live voice errors are reported and recover without replaying pending approvals', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  const handler = source.split('onError: (message) => {')[1]?.split('// The server emits both modern user-input')[0] ?? '';
  assert.ok(handler.length > 0);
  assert.ok(handler.includes('client.sendClientMessage("repair.client.runtime.error"'));
  assert.ok(handler.includes('shouldRecoverFromFatalVoiceError(failure.fatal, false, failure.code)'));
  assert.ok(handler.includes('reconnectRequestedRef.current = true'));
  assert.ok(handler.includes('if (failure.fatal && (pendingRef.current || approvalInFlightRef.current))'));
  assert.match(handler, /Smoke test stopped because the voice runtime reported a fatal session error/);
});
test('unusable live voice processors recover only when no approval is pending', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  const handler = source.split("if (message.type === 'repair.runtime.diagnostic')")[1]?.split(
    "if (message.type === 'repair.stt.status')",
  )[0] ?? '';
  assert.ok(handler.includes('message.processorUsable === false'));
  assert.ok(handler.includes('shouldRecoverFromFatalVoiceError(true, false, code)'));
  assert.ok(handler.includes('reconnectRequestedRef.current = true'));
  assert.ok(handler.includes('if (pendingRef.current || approvalInFlightRef.current)'));
  assert.ok(handler.includes('if (selectedTextOnly)'));
  assert.ok(handler.includes('No action was replayed'));
});

test('existing and new receptionist voice sessions use direct Gemini STT and TTS', () => {
  const server = readFileSync(new URL('../../agent/main.py', import.meta.url), 'utf8');
  const api = readFileSync(new URL('../server/routes/api.ts', import.meta.url), 'utf8');
  const app = readFileSync(new URL('./App.tsx', import.meta.url), 'utf8');
  assert.match(server, /stt = create_gemini_stt_service\(\)/);
  assert.match(server, /tts = create_gemini_tts_service\(\)/);
  assert.doesNotMatch(server, /CartesiaSTTFailoverStrategy|GeminiFallbackTurnFrameAdapter|ServiceSwitcher/);
  assert.match(api, /receptionist\.voice_output_mode !== 'native'/);
  assert.match(api, /receptionist_config: \{ \.\.\.receptionist, voice_output_mode: 'native' \}/);
  assert.match(api, /const voiceOutputMode = 'native'/);
  assert.match(api, /voice_output_mode: 'native'/);
  assert.match(app, /Gemini is the primary and only speech provider/);
  assert.doesNotMatch(app, /Cartesia mode uses Cartesia Ink/);
});

test('Gemini caller turns keep VAD start and use only final transcripts as fallback', () => {
  const server = readFileSync(new URL('../../agent/main.py', import.meta.url), 'utf8');
  assert.match(server, /VADUserTurnStartStrategy\(\)/);
  assert.match(server, /TranscriptionUserTurnStartStrategy\(use_interim=False\)/);
  assert.match(server, /UserTurnStrategies\(start=\[[\s\S]*?VADUserTurnStartStrategy\(\),[\s\S]*?TranscriptionUserTurnStartStrategy\(use_interim=False\)/);
  assert.doesNotMatch(server, /ExternalUserTurnStrategies/);
});

test('STT and TTS service failures preserve the browser session and emit one shared fallback notice', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  const handler = source.split("if (message.type === 'repair.runtime.diagnostic')")[1]?.split(
    "if (message.type === 'repair.stt.status')",
  )[0] ?? '';
  assert.match(source, /const speechFailoverNoticeRef = useRef\(false\)/);
  assert.match(source, /if \(!speechFailoverNoticeRef\.current\)/);
  assert.match(source, /speechInputUnavailable\s*\|\|\s*speechOutputUnavailable/);
  const speechBranch = handler.indexOf('if (speechInputUnavailable || speechOutputUnavailable) {');
  const disconnectBranch = handler.indexOf('} else if (processorUsable === false) {');
  assert.ok(speechBranch >= 0 && disconnectBranch > speechBranch);
  assert.match(handler, /Gemini speech recognition is temporarily unavailable/);
  assert.match(handler, /Gemini speech output is temporarily unavailable/);
  assert.doesNotMatch(handler, /primary-provider-error-handled-by-gemini-fallback/);
});

test('non-fatal speech-provider errors are audited without flashing a blocking banner', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  const onErrorStart = source.indexOf('onError: (message) => {');
  const fallbackGuard = source.indexOf("if (!failure.fatal && failure.kind === 'speech')", onErrorStart);
  const blockingBanner = source.indexOf('setError(failure.message)', onErrorStart);
  assert.ok(fallbackGuard >= 0);
  assert.ok(blockingBanner > fallbackGuard, 'non-fatal speech errors must return before showing the blocking error banner');
  assert.match(source, /nonfatal-gemini-speech-error-session-preserved/);
});

test('keeps the upstream Pipecat interruption-audio fix pinned', () => {
  const packageJson = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
    dependencies: Record<string, string>;
  };
  assert.equal(packageJson.dependencies['@pipecat-ai/client-js'], '1.20.0');
  assert.equal(packageJson.dependencies['@pipecat-ai/websocket-transport'], '1.9.1');
});


test('text-only receptionist mode authenticates the same session but requests no microphone or audio', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  assert.match(source, /text_only/);
  assert.match(source, /start\(\{ textOnly: true \}\)/);
  assert.match(source, /client\.sendClientMessage\("repair\.text\.input",\s*\{\s*inputId:\s*crypto\.randomUUID\(\),\s*text:\s*content/s);
  assert.match(source, /const inputId = crypto\.randomUUID\(\)/);
  assert.match(source, /repair\.text\.input\.accepted/);
  assert.doesNotMatch(source, /client\.sendText\(/);
  assert.match(source, /mediaManager:\s*selectedTextOnly\s*\?\s*createTextOnlyMediaManager\(\)\s*as never/);
  assert.match(source, /if \(selectedTextOnly\) \{\s*\/\/ The socket is open,[\s\S]*?voicePhaseRef\.current = 'connecting';\s*setStatus\('connecting'\);[\s\S]*?return;/);
  assert.match(source, /serverReadyRef\.current = true/);
  assert.match(source, /!serverReadyRef\.current \|\| pendingFunctionCallIdsRef\.current\.size > 0 \|\| !content \|\| sendingText \|\| textSmokeRef\.current\.running \|\| textScriptRef\.current\.running/);
  assert.match(source, /!serverReadyRef\.current \|\| !clientRef\.current\s*\|\| textSmokeRef\.current\.running/);
  assert.match(source, /onBotLlmText:\s*\(data\)\s*=>/);
  assert.match(source, /Run 3-step text smoke test/);
  assert.match(source, /Please do not book anything/);
  assert.match(source, /repair\.stt\.status/);
});

test('voice startup diagnostics separate token, WebSocket, server-ready and microphone stages', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  assert.match(source, /voice-token-request-started/);
  assert.match(source, /voice-token-response-received/);
  assert.match(source, /websocket-connect-started/);
  assert.match(source, /websocket-connected/);
  assert.match(source, /bot-ready/);
  assert.match(source, /microphone-track-started/);
  assert.match(source, /Connected · starting microphone/);
});

test('text-only smoke sequence checks direct booking intent and calendar availability without booking actions', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  const smoke = source.split('const textSmokePrompts = [')[1]?.split('];', 1)[0] ?? '';
  assert.match(smoke, /book a consultation/i);
  assert.match(smoke, /available next week/i);
  assert.match(smoke, /check those available consultation slots again/i);
  assert.equal((smoke.match(/do not book anything/gi) ?? []).length, 2);
  assert.match(source, /toolRequired/);
  assert.match(source, /awaitingAssistantResponse/);
  assert.match(source, /onLLMFunctionCallInProgress/);
  assert.match(source, /onLLMFunctionCallStopped/);
  assert.match(source, /Text-only smoke test passed/);
});


test('text-only mode uses a no-op media manager and waits for bot-ready before sending text', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  assert.match(source, /createTextOnlyMediaManager\(\)/);
  assert.match(source, /serverReadyRef\.current/);
  assert.match(source, /disabled=\{!serverReadyRef\.current/);
});

test('text-only mode does not initialize browser audio or microphone media', async () => {
  const { createTextOnlyMediaManager } = await import('./text-only-media-manager.js');
  const manager = createTextOnlyMediaManager();
  await manager.initialize();
  await manager.connect();
  assert.deepEqual(await manager.getAllMics(), []);
  assert.deepEqual(await manager.getAllCams(), []);
  assert.deepEqual(await manager.getAllSpeakers(), []);
  assert.equal(manager.isMicEnabled, false);
  assert.equal(manager.isCamEnabled, false);
  assert.equal(manager.mediaSupport.mic, false);
  assert.equal(manager.mediaSupport.cam, false);
  assert.equal(manager.mediaSupport.screenShare, false);
  await manager.disconnect();
});


test('text-only smoke test fails when the calendar tool reports an error', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  assert.ok(source.includes("const status = typeof message.status === 'string' ? message.status : 'unknown'"));
  assert.ok(source.includes("if (status === 'succeeded')"));
  assert.ok(source.includes("smoke.toolSucceeded = true"));
  assert.ok(source.includes("failed because the calendar lookup was not verified"));
  assert.ok(source.includes("smoke.toolRequired && !smoke.toolSucceeded"));
});

test('text-only caller messages are inserted before sending and server echoes cannot reorder them', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  assert.ok(source.includes("if (textOnlyRef.current) return;"));
  assert.ok(source.includes('appendTranscript({ role: "user", text: textSmokePrompts[nextStep] })'));
  assert.ok(source.includes('appendTranscript({ role: "user", text: content })'));
  assert.ok(source.includes("rows.some((item) => item.role === 'assistant' && item.text === greeting)"));
});


test('text smoke test correlates each step and calendar result with its active WebSocket session', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  assert.ok(source.includes('client.sendClientMessage("repair.text.smoke.step.started"'));
  assert.ok(source.includes('client.sendClientMessage("repair.tool.diagnostic.ack"'));
  assert.ok(source.includes('event: "step-sent"'));
  assert.ok(source.includes('event: "calendar-diagnostic-received"'));
  assert.ok(source.includes("voiceSessionIdRef.current ?? \"unavailable\""));
});


test('text smoke waits for Pipecat function calls to finish before advancing', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  assert.ok(source.includes('onLLMFunctionCallInProgress: (data) =>'));
  assert.ok(source.includes('onLLMFunctionCallStopped: (data) =>'));
  assert.ok(source.includes('pendingFunctionCallIdsRef.current.add(data.tool_call_id)'));
  assert.ok(source.includes('pendingFunctionCallIdsRef.current.delete(data.tool_call_id)'));
  assert.ok(source.includes('pendingFunctionCallIdsRef.current.size > 0 || !smoke.awaitingAssistantResponse'));
  assert.ok(source.includes('smoke.awaitingAssistantResponse = true'));
  assert.ok(!source.includes('postToolResponseStarted'));
});

test('a fatal runtime error cancels the active text smoke timeout immediately', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  assert.ok(source.includes('if (failure.fatal && selectedTextOnly && textSmokeRef.current.running)'));
  assert.ok(source.includes('if (smoke.timeout !== null) window.clearTimeout(smoke.timeout)'));
  assert.ok(source.includes('Smoke test stopped because the voice runtime reported a fatal session error.'));
});


test('manual messages, smoke tests and custom scripts cannot overlap active Pipecat calls or each other', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  assert.ok(source.includes('pendingFunctionCallIdsRef.current.size > 0 || !content || sendingText || textSmokeRef.current.running || textScriptRef.current.running'));
  assert.ok(source.includes('textScriptRef.current.running || textSmokeRef.current.running'));
  assert.ok(source.includes('textSmokeRef.current.running || textScriptRef.current.running'));
  assert.ok(source.includes('disabled={!serverReadyRef.current || pendingFunctionCallIdsRef.current.size > 0'));
  assert.ok(source.includes('if (pendingFunctionCallIdsRef.current.size > 0 || !smoke.awaitingAssistantResponse)'));
});

test('text-only fatal errors report a safe code to the active backend session', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  assert.ok(source.includes('client.sendClientMessage("repair.client.runtime.error"'));
  assert.ok(source.includes('code: failure.code'));
  assert.ok(source.includes('pendingFunctionCalls: pendingFunctionCallIdsRef.current.size'));
  assert.ok(source.includes('code: failure.code,'));
});


test('startup metrics cannot send from onConnected before client.connect resolves', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  const connectedHandler = source.split('onConnected: () => {')[1]?.split('onDisconnected: () => {')[0] ?? '';
  assert.ok(connectedHandler.length > 0);
  assert.match(connectedHandler, /recordStartupMetric\('websocket_connected'\)/);
  assert.doesNotMatch(connectedHandler, /flushStartupMetrics|startupMetricQueue\.markReady|sendClientMessage/);

  const connectCall = source.indexOf('await client.connect({ wsUrl: websocketUrl, token: tokenData.token });');
  const readyGate = source.indexOf('startupMetricQueue.markReady()', connectCall);
  assert.ok(connectCall >= 0, 'the awaited connect call must exist');
  assert.ok(readyGate > connectCall, 'startup metrics must be released only after connect resolves');
});


test('voice transcript uses only the canonical UserInput event, not the deprecated duplicate stream', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  assert.match(source, /onUserInput:\s*\(data\)\s*=>\s*handleUserTranscript\(data, client\)/);
  assert.doesNotMatch(source, /onUserTranscript:\s*\(data\)/);
});

test('server-detected microphone ingress stalls re-acquire the real input device with bounded recovery', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  const handler = source.split("if (message.type === 'repair.audio.ingress.stalled')")[1]?.split(
    "if (message.type === 'repair.audio.ingress.restored')",
  )[0] ?? '';
  assert.match(handler, /restartMicrophoneForIngressStall\?\./);
  assert.match(source, /client\.getAllMics\(\)/);
  assert.match(source, /client\.updateMic\(deviceId\)/);
  assert.match(source, /client\.enableMic\(false\)/);
  assert.match(source, /client\.enableMic\(true\)/);
  assert.match(source, /ingressMicRestartAttempts >= 3/);
  assert.match(source, /repair\.audio\.ingress\.restored/);
});

test('interrupted assistant questions are explicitly requested on resume and never replayed as actions', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  assert.match(source, /interruptedAssistantSpeechRef\.current = true/);
  assert.match(source, /repeatInterruptedAssistantSpeech,/);
  assert.match(source, /interruptedAssistantSpeechRef\.current = false/);
  const api = readFileSync(new URL('../server/routes/api.ts', import.meta.url), 'utf8');
  assert.match(api, /'audio_ingress_stalled',\s*'audio_ingress_restored'/);
});



test('legacy STT and TTS notices share one stable Gemini recovery prompt', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  assert.match(source, /const speechFailoverNoticeRef = useRef\(false\)/);
  assert.match(source, /if \(!speechFailoverNoticeRef\.current\)/);
  const tts = source.split("if (message.type === 'repair.tts.failover')")[1]?.split(
    "if (message.type === 'repair.stt.status')",
  )[0] ?? '';
  const stt = source.split("if (message.type === 'repair.stt.failover')")[1]?.split(
    "if (message.type === 'repair.stt.status')",
  )[0] ?? '';
  assert.match(tts, /speechFailoverNoticeRef\.current = true/);
  assert.match(stt, /speechFailoverNoticeRef\.current = true/);
  assert.match(tts, /speech provider changed during this call\. Gemini voice is active and the call remains connected/);
  assert.match(stt, /speech provider changed during this call\. Gemini voice is active and the call remains connected/);
  assert.doesNotMatch(tts, /client\.disconnect|reconnectRequestedRef/);
  assert.doesNotMatch(stt, /client\.disconnect|reconnectRequestedRef/);
});

test('Gemini TTS failures switch to browser speech only after an output failure and preserve the transcript', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  assert.match(source, /speechOutputUnavailableRef\.current = true/);
  assert.match(source, /flushBrowserFallbackSpeech\(\)/);
  assert.match(source, /new SpeechSynthesisUtterance\(text\)/);
  assert.match(source, /pendingBrowserSpeechTextRef\.current\.push\(data\.text\)/);
  assert.match(source, /consumeBrowserFallbackText\(data\.text\)/);
  assert.match(source, /if \(speechOutputUnavailableRef\.current\) return/);
  assert.match(source, /Local browser speech is being used as a temporary fallback/);
  assert.match(source, /if \(textOnlyRef\.current \|\| !speechOutputUnavailableRef\.current/);
  assert.match(source, /cancelBrowserFallbackSpeech\(\)/);
});

test('approved calendar actions are never replayed during disconnect, fatal recovery or planned rollover', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  const disconnected = source.split('onDisconnected: () => {')[1]?.split('onBotReady: () => {')[0] ?? '';
  const errorHandler = source.split('onError: (message) => {')[1]?.split('// The server emits both modern user-input')[0] ?? '';
  const rollover = source.split('const maybeRollover = () => {')[1]?.split('};')[0] ?? '';
  assert.match(disconnected, /approvalInFlightRef\.current/);
  assert.match(errorHandler, /pendingRef\.current \|\| approvalInFlightRef\.current/);
  assert.match(rollover, /pendingRef\.current \|\| approvalInFlightRef\.current/);
  assert.match(source, /if \(pendingRef\.current \|\| approvalInFlightRef\.current\)/);
  assert.match(source, /approvalInFlightRef\.current = approved/);
  assert.match(source, /approvalInFlightRef\.current = false/);
});

test('duplicate approval cards are rejected while another action is awaiting approval or processing', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  const approvalHandler = source.split("if (message.type === 'repair.approval.request' &&")[1]?.split("if (message.type === 'repair.approval.received')")[0] ?? '';
  assert.match(approvalHandler, /pendingRef\.current \|\| approvalInFlightRef\.current/);
  assert.match(approvalHandler, /repair\.approval\.response/);
  assert.match(approvalHandler, /approved: false/);
});

test('caller-withdrawn consent immediately clears the outstanding approval card', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  const handler = source.split("if (message.type === 'repair.approval.expired'")[1]?.split(
    "if (message.type === 'repair.booking.result')",
  )[0] ?? '';
  assert.match(handler, /message\.reason === 'caller_withdrew_consent'/);
  assert.match(handler, /setPending\(\(current\)/);
  assert.match(handler, /approvalInFlightRef\.current = false/);
  assert.match(handler, /caller withdrew consent[\s\S]*no calendar change was made/i);
});

test('non-fatal Gemini speech throttles do not leave a repeated blocking error banner', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  const speechError = source.split("if (!failure.fatal && failure.kind === 'speech')")[1]?.split(
    'clearTurnResponseTimer();',
  )[0] ?? '';
  assert.match(speechError, /speechOutputUnavailableRef\.current = true/);
  assert.match(speechError, /flushBrowserFallbackSpeech\(\)/);
  assert.match(speechError, /setError\(''\)/);
  assert.doesNotMatch(speechError, /setError\(failure\.message\)/);
  assert.match(source, /speechInputUnavailableNoticeRef\.current/);
  assert.match(source, /Gemini speech recognition is recovering/);
});

test('voice-token and client warmup are prefetched before the user presses Start', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  const warmupStart = source.indexOf('// Warm the shared Python function as soon as the voice screen is opened.');
  const warmupEnd = source.indexOf('}, [tenant.id]);', warmupStart);
  const warmup = warmupStart >= 0 && warmupEnd > warmupStart ? source.slice(warmupStart, warmupEnd) : '';
  assert.match(warmup, /fetch\('\/api\/voice'/);
  assert.match(warmup, /getVoiceToken\(tokenController\.signal\)/);
  assert.match(warmup, /scheduleRefresh\(getVoiceTokenRefreshDelayMs/);
  assert.match(source, /const playerWarmup = client\.initDevices\(\)/);
  assert.match(source, /client\.connect\(\{ wsUrl: websocketUrl, token: tokenData\.token \}\)/);
});

test('call-log persistence is no longer awaited before the voice WebSocket is accepted', () => {
  const source = readFileSync(new URL('../../agent/main.py', import.meta.url), 'utf8');
  const endpoint = source.split('async def websocket_endpoint')[1]?.split('if __name__ == "__main__"')[0] ?? '';
  assert.match(endpoint, /call_log_task = asyncio\.create_task\(insert_browser_call_log\(tenant_id\)\)/);
  assert.match(endpoint, /clinic_result = await load_company_config\(tenant_id\)/);
  assert.doesNotMatch(endpoint, /await asyncio\.gather\([\s\S]*?insert_browser_call_log\(tenant_id\)/);
  const ready = source.split('@rtvi\.event_handler\("on_client_ready"\)')[1]?.split('@transport\.event_handler')[0] ?? '';
  assert.match(ready, /publish_call_log_after_ready/);
  assert.match(ready, /repair\.call\.log/);
});
