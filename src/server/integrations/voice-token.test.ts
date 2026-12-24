import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { voiceTokenSigningKeyHex } from '../config.js';

const originalSecret = process.env.PLATFORM_JWT_SIGNING_SECRET;
const originalSessionSecret = process.env.DASHBOARD_SESSION_SECRET;
const originalNodeEnv = process.env.NODE_ENV;

afterEach(() => {
  if (originalSecret === undefined) delete process.env.PLATFORM_JWT_SIGNING_SECRET;
  else process.env.PLATFORM_JWT_SIGNING_SECRET = originalSecret;
  if (originalSessionSecret === undefined) delete process.env.DASHBOARD_SESSION_SECRET;
  else process.env.DASHBOARD_SESSION_SECRET = originalSessionSecret;
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnv;
});

test('Node derives the same tenant signing-key vector used by the Python voice runtime', () => {
  process.env.NODE_ENV = 'test';
  process.env.PLATFORM_JWT_SIGNING_SECRET = 'a'.repeat(64);
  assert.equal(
    voiceTokenSigningKeyHex('00000000-0000-4000-8000-000000000001'),
    '065941f110e9f3982e5bd6952d647bf8c0f67b037d55294309ba9e9521aba119',
  );
});

test('different firms receive different derived voice-signing keys', () => {
  process.env.NODE_ENV = 'test';
  process.env.PLATFORM_JWT_SIGNING_SECRET = 'a'.repeat(64);
  const first = voiceTokenSigningKeyHex('00000000-0000-4000-8000-000000000001');
  const second = voiceTokenSigningKeyHex('00000000-0000-4000-8000-000000000002');
  assert.notEqual(first, second);
});
