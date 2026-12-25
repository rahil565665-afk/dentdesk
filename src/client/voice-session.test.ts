import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getVoiceErrorDetails, shouldReportUnexpectedDisconnect } from './voice-session.js';

test('graceful assistant goodbye does not report a transport failure', () => assert.equal(shouldReportUnexpectedDisconnect(true, false, false), false));
test('user-requested stop does not report a transport failure', () => assert.equal(shouldReportUnexpectedDisconnect(false, true, false), false));
test('real session errors are not overwritten by a disconnect callback', () => assert.equal(shouldReportUnexpectedDisconnect(false, false, true), false));
test('unplanned network or server disconnect is reported', () => assert.equal(shouldReportUnexpectedDisconnect(false, false, false), true));

test('maps a non-fatal Gemini completion timeout to an actionable message', () => {
  const result = getVoiceErrorDetails({ data: { error: 'LLM completion timeout', fatal: false } });
  assert.equal(result.fatal, false);
  assert.match(result.message, /Gemini connection/);
});

test('maps Cartesia TTS startup failures without exposing provider payloads', () => {
  const result = getVoiceErrorDetails({ data: { error: 'CartesiaTTSService failed: private account response', fatal: false } });
  assert.equal(result.fatal, false);
  assert.match(result.message, /Cartesia connection/);
  assert.doesNotMatch(result.message, /private account response/);
});

test('preserves fatality while sanitizing unknown transport errors', () => {
  const result = getVoiceErrorDetails({ data: { error: 'Bearer secret-token websocket error', fatal: true } });
  assert.equal(result.fatal, true);
  assert.doesNotMatch(result.message, /secret-token/);
});
