import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { getAudioPlaybackFailure } from './voice-audio.js';

test('normal track replacement AbortError is not shown as a playback failure', () => {
  assert.equal(getAudioPlaybackFailure({ name: 'AbortError' }), null);
});

test('browser autoplay rejection has a specific recovery message', () => {
  const failure = getAudioPlaybackFailure({ name: 'NotAllowedError' });
  assert.equal(failure?.kind, 'autoplay-blocked');
  assert.match(failure?.message ?? '', /click or tap inside the voice tester/i);
  assert.doesNotMatch(failure?.message ?? '', /volume|speaker level|audio level/i);
});

test('unsupported remote stream is distinguished from autoplay policy', () => {
  const failure = getAudioPlaybackFailure({ name: 'NotSupportedError' });
  assert.equal(failure?.kind, 'unsupported-stream');
  assert.match(failure?.message ?? '', /incoming receptionist audio stream/i);
});

test('unknown playback errors are sanitized and do not expose provider payloads', () => {
  const failure = getAudioPlaybackFailure({
    name: 'OperationError',
    message: 'private provider response including api-key=secret-value',
  });
  assert.equal(failure?.kind, 'playback-failed');
  assert.doesNotMatch(failure?.message ?? '', /secret-value|private provider response/i);
});

test('voice tester does not infer playback failure from audio-level meter silence', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /onRemoteAudioLevel|onClientBotAudioLevel|no audible playback level/i);
  assert.match(source, /browser-playback-started/);
  assert.match(source, /audio-element-error/);
});
