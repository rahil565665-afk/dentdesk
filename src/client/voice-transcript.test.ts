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
  assert.match(disconnected, /if\s*\(pendingRef\.current\)/);
  assert.match(disconnected, /start\(\{\s*resume:\s*true\s*\}\)/);
});

test('assistant output deduplication resets at each LLM response and suppresses duplicate events', () => {
  const source = readFileSync(new URL('./VoiceTester.tsx', import.meta.url), 'utf8');
  assert.match(source, /onBotLlmStarted:\s*\(\)\s*=>\s*\{/);
  assert.match(source, /shouldRenderAssistantOutput\(assistantOutputSeenRef\.current, data\.text\)/);
  assert.match(source, /duplicate-assistant-output-suppressed/);
});

test('keeps the upstream Pipecat interruption-audio fix pinned', () => {
  const packageJson = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
    dependencies: Record<string, string>;
  };
  assert.equal(packageJson.dependencies['@pipecat-ai/client-js'], '1.17.0');
  assert.equal(packageJson.dependencies['@pipecat-ai/websocket-transport'], '1.8.3');
});
