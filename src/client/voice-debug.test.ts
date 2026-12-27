import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTextTestScript } from './voice-debug.js';

test('parses a multi-turn script and ignores blank lines', () => {
  const result = parseTextTestScript('\nI want to book a consultation.\n\nCan you check next week?\n');
  assert.deepEqual(result, {
    ok: true,
    messages: ['I want to book a consultation.', 'Can you check next week?'],
  });
});

test('rejects empty scripts', () => {
  const result = parseTextTestScript(' \n\t\n');
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /at least one caller message/i);
});

test('enforces the maximum number of turns', () => {
  const result = parseTextTestScript('one\ntwo\nthree', { maxMessages: 2 });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /at most 2/i);
});

test('enforces the per-turn character limit without truncating messages', () => {
  const result = parseTextTestScript('ok\n123456', { maxCharsPerMessage: 5 });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /message 2 exceeds/i);
});

test('preserves caller sentence punctuation and message order', () => {
  const result = parseTextTestScript('First?\nSecond!\nThird.');
  assert.deepEqual(result, { ok: true, messages: ['First?', 'Second!', 'Third.'] });
});
