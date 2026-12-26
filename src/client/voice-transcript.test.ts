import assert from 'node:assert/strict';
import { test } from 'node:test';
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
