import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shouldReportUnexpectedDisconnect } from './voice-session.js';

test('graceful assistant goodbye does not report a transport failure', () => {
  assert.equal(shouldReportUnexpectedDisconnect(true, false, false), false);
});

test('user-requested stop does not report a transport failure', () => {
  assert.equal(shouldReportUnexpectedDisconnect(false, true, false), false);
});

test('real session errors are not overwritten by a disconnect callback', () => {
  assert.equal(shouldReportUnexpectedDisconnect(false, false, true), false);
});

test('unplanned network or server disconnect is reported', () => {
  assert.equal(shouldReportUnexpectedDisconnect(false, false, false), true);
});
