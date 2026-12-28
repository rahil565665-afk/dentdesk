import assert from 'node:assert/strict';
import test from 'node:test';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  runTenantIntegrationTests,
  type TenantIntegrationTestInput,
} from './integration-tests.js';

function makeDb() {
  const markers = new Map<string, Record<string, unknown>>();
  let nextId = 0;
  const from = (table: string) => {
    let inserted: Record<string, unknown> | null = null;
    let selectedId = '';
    let deleting = false;
    const query: Record<string, any> = {
      select: () => query,
      eq: (column: string, value: string) => {
        if (column === 'id') selectedId = value;
        return query;
      },
      insert: (row: Record<string, unknown>) => {
        inserted = row;
        return query;
      },
      delete: () => {
        deleting = true;
        return query;
      },
      maybeSingle: async () => {
        if (table === 'dentdesk_firm') return { data: { id: '00000000-0000-4000-8000-000000000001' }, error: null };
        if (table === 'dentdesk_audit_events') {
          const row = markers.get(selectedId);
          return { data: row ?? null, error: null };
        }
        return { data: null, error: null };
      },
      single: async () => {
        const id = `marker-${++nextId}`;
        const row = { id, ...inserted };
        markers.set(id, row);
        return { data: { id }, error: null };
      },
      then: (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) => {
        if (deleting) {
          markers.delete(selectedId);
          return Promise.resolve({ error: null }).then(resolve, reject);
        }
        if (inserted) {
          const id = `marker-${++nextId}`;
          markers.set(id, { id, ...inserted });
          inserted = null;
        }
        return Promise.resolve({ error: null }).then(resolve, reject);
      },
    };
    return query;
  };
  return {
    client: { from } as unknown as SupabaseClient,
    markers,
  };
}

const baseInput: TenantIntegrationTestInput = {
  tenantId: '00000000-0000-4000-8000-000000000001',
  firmName: 'Northstar Legal Group',
  timeZone: 'America/New_York',
  receptionistConfig: { calcom: { event_type_id: 123 } },
  geminiApiKey: 'gemini-secret',
  calcomApiKey: 'calcom-secret',
  includeBookingTest: false,
};

function syntheticWavBase64(): string {
  const sampleRate = 24_000;
  const samples = 2_400;
  const dataBytes = samples * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write('WAVE', 8);
  wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples; i += 1) {
    wav.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 900), 44 + i * 2);
  }
  return wav.toString('base64');
}

function geminiFetchResponse(url: string, init?: RequestInit): Response | null {
  if (!url.includes('generativelanguage.googleapis.com')) return null;
  if (url.includes('gemini-3.8-flash-lite-tts:generateContent')) {
    assert.equal(new Headers(init?.headers).get('x-goog-api-key'), 'gemini-secret');
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/wav', data: syntheticWavBase64() } }] } }],
    }), { status: 200 });
  }
  return new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: 'CounselDesk integration check passed.' }] } }],
  }), { status: 200 });
}

function fakeGeminiLiveSttSocketFactory(
  inspect?: (url: string, options: { handshakeTimeout: number }, stats: { audioBytes: number; chunks: number }) => void,
  finalTranscript = true,
) {
  return (url: string, options: { handshakeTimeout: number }) => {
    const listeners = new Map<string, (value?: unknown) => void>();
    const stats = { audioBytes: 0, chunks: 0 };
    const socket: any = {
      readyState: 1,
      on(event: string, listener: (value?: unknown) => void) {
        listeners.set(event, listener);
        if (event === 'open') {
          inspect?.(url, options, stats);
          setTimeout(() => listener(), 0);
        }
        return socket;
      },
      send(value: Buffer | string) {
        if (typeof value !== 'string') return;
        const message = JSON.parse(value) as Record<string, any>;
        if (message.setup) {
          setTimeout(() => listeners.get('message')?.(Buffer.from(JSON.stringify({ setupComplete: {} }))), 0);
        }
        const audio = message.realtimeInput?.audio;
        if (audio?.data) {
          stats.audioBytes += Buffer.from(audio.data, 'base64').length;
          stats.chunks += 1;
        }
        if (message.realtimeInput?.audioStreamEnd) {
          const transcriptFrame = finalTranscript
            ? { inputTranscription: { text: 'CounselDesk integration check.' }, turnComplete: true }
            : { interimInputTranscription: { text: 'CounselDesk interim only.' }, turnComplete: true };
          setTimeout(() => listeners.get('message')?.(Buffer.from(JSON.stringify({
            serverContent: transcriptFrame,
          }))), 0);
        }
      },
      close() {
        socket.readyState = 3;
        setTimeout(() => listeners.get('close')?.(), 0);
      },
    };
    return socket;
  };
}

function slotPayload() {
  return {
    data: {
      '2026-12-28': [{
        start: '2026-12-28T14:00:00Z',
        end: '2026-12-28T14:30:00Z',
      }],
    },
  };
}

test('safe suite checks Supabase, Gemini reasoning, Gemini TTS and Gemini Live STT without creating a booking', async () => {
  const db = makeDb();
  const requested: string[] = [];
  const sttProtocol: { value?: { url: string; options: { handshakeTimeout: number }; stats: { audioBytes: number; chunks: number } } } = {};
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    requested.push(url);
    const geminiResponse = geminiFetchResponse(url, init);
    if (geminiResponse) return geminiResponse;
    if (url.includes('/slots?')) {
      return new Response(JSON.stringify(slotPayload()), { status: 200 });
    }
    throw new Error('Unexpected test request');
  };

  const result = await runTenantIntegrationTests(baseInput, {
    db: db.client,
    fetchImpl,
    now: () => new Date('2026-12-26T12:00:00.000Z'),
    geminiLiveWebSocketFactory: fakeGeminiLiveSttSocketFactory((url, options, stats) => {
      sttProtocol.value = { url, options, stats };
    }),
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.results.map((row) => row.status), ['passed', 'passed', 'passed', 'passed', 'passed']);
  assert.equal(result.results.find((row) => row.id === 'gemini_tts')?.status, 'passed');
  assert.equal(result.results.find((row) => row.id === 'gemini_stt')?.status, 'passed');
  assert.equal(requested.some((url) => url.endsWith('/bookings')), false);
  assert.equal([...db.markers.values()].filter((row) => row.event_type === 'integration_test_run').length, 1);
  assert.ok(sttProtocol.value);
  const capturedSttProtocol = sttProtocol.value as NonNullable<typeof sttProtocol.value>;
  assert.match(capturedSttProtocol.url, /google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent/);
  assert.match(capturedSttProtocol.url, /key=gemini-secret/);
  assert.equal(capturedSttProtocol.options.handshakeTimeout, 12_000);
  assert.ok(capturedSttProtocol.stats.audioBytes > 0);
  assert.ok(capturedSttProtocol.stats.chunks > 0);
});

test('Gemini Live STT check does not treat an interim-only transcript as success', async () => {
  const db = makeDb();
  const fetchImpl: typeof fetch = async (input, init) => {
    const response = geminiFetchResponse(String(input), init);
    if (response) return response;
    throw new Error('Unexpected request');
  };
  const result = await runTenantIntegrationTests(baseInput, {
    db: db.client,
    fetchImpl,
    now: () => new Date('2026-12-26T12:00:00.000Z'),
    geminiLiveWebSocketFactory: fakeGeminiLiveSttSocketFactory(undefined, false),
  });
  assert.equal(result.results.find((row) => row.id === 'gemini_tts')?.status, 'passed');
  assert.equal(result.results.find((row) => row.id === 'gemini_stt')?.status, 'failed');
  assert.equal(result.ok, false);
});

test('booking round-trip records synthetic attendee then cancels Cal.com and marks the firm row cancelled', async () => {
  const db = makeDb();
  const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
  const persisted: Array<Record<string, unknown>> = [];
  const statuses: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    calls.push({ url, method, body });
    const geminiResponse = geminiFetchResponse(url, init);
    if (geminiResponse) return geminiResponse;
    if (url.includes('/slots?')) return new Response(JSON.stringify(slotPayload()), { status: 200 });
    if (url.endsWith('/bookings') && method === 'POST') {
      return new Response(JSON.stringify({ data: {
        uid: 'synthetic-test-booking-123',
        status: 'accepted',
        start: '2026-12-28T14:00:00Z',
        end: '2026-12-28T14:30:00Z',
      } }), { status: 201 });
    }
    if (url.endsWith('/bookings/synthetic-test-booking-123/cancel') && method === 'POST') {
      return new Response(JSON.stringify({ data: { uid: 'synthetic-test-booking-123', status: 'cancelled' } }), { status: 200 });
    }
    throw new Error('Unexpected test request');
  };

  const result = await runTenantIntegrationTests({ ...baseInput, includeBookingTest: true }, {
    db: db.client,
    fetchImpl,
    now: () => new Date('2026-12-26T12:00:00.000Z'),
    geminiLiveWebSocketFactory: fakeGeminiLiveSttSocketFactory(),
    recordAppointmentImpl: async (value) => { persisted.push(value); },
    updateAppointmentStatusImpl: async (_tenantId, _uid, status) => { statuses.push(status); },
  });

  const booking = result.results.find((row) => row.id === 'booking');
  const createCall = calls.find((call) => call.url.endsWith('/bookings') && call.method === 'POST');
  const cancelCall = calls.find((call) => call.url.includes('/cancel') && call.method === 'POST');
  assert.equal(booking?.status, 'passed');
  assert.equal(result.cleanupRequired, false);
  assert.equal(createCall?.body?.eventTypeId, 123);
  const attendee = createCall?.body?.attendee as Record<string, unknown>;
  assert.equal(attendee?.phoneNumber, '+14155550123');
  assert.match(String(attendee?.email), /^counseldesk-integration-[0-9a-f-]+@example\.com$/);
  assert.ok(cancelCall);
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0]?.bookingUid, 'synthetic-test-booking-123');
  assert.equal(persisted[0]?.phone, '+14155550123');
  assert.deepEqual(statuses, ['cancelled']);
});

test('Cal.com validation errors expose only safe field paths, never provider messages or submitted values', async () => {
  const db = makeDb();
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const geminiResponse = geminiFetchResponse(url, init);
    if (geminiResponse) return geminiResponse;
    if (url.includes('/slots?')) return new Response(JSON.stringify({
      message: 'secret provider response plus caller phone +14155550123',
      issues: [{ path: ['attendee', 'phoneNumber'], message: 'private validation payload' }],
    }), { status: 400 });
    throw new Error('Unexpected request');
  };
  const result = await runTenantIntegrationTests(baseInput, {
    db: db.client,
    fetchImpl,
    now: () => new Date('2026-12-26T12:00:00.000Z'),
    geminiLiveWebSocketFactory: fakeGeminiLiveSttSocketFactory(),
  });
  const cal = result.results.find((row) => row.id === 'calcom');
  assert.equal(cal?.status, 'failed');
  assert.match(cal?.message ?? '', /attendee\.phoneNumber/);
  assert.doesNotMatch(cal?.message ?? '', /private validation payload|\+14155550123|secret provider response/);
});

test('missing integrations are marked skipped and do not trigger external requests', async () => {
  const db = makeDb();
  let fetchCount = 0;
  const result = await runTenantIntegrationTests({
    ...baseInput,
    geminiApiKey: '',
    calcomApiKey: '',
  }, {
    db: db.client,
    fetchImpl: async () => {
      fetchCount += 1;
      throw new Error('Not expected');
    },
    now: () => new Date('2026-12-26T12:00:00.000Z'),
  });
  assert.equal(result.ok, true);
  assert.equal(fetchCount, 0);
  assert.deepEqual(result.results.map((row) => row.status), ['passed', 'skipped', 'skipped', 'skipped', 'skipped']);
});

test('booking validation errors expose only field paths and do not leave a test booking', async () => {
  const db = makeDb();
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const geminiResponse = geminiFetchResponse(url, init);
    if (geminiResponse) return geminiResponse;
    if (url.includes('/slots?')) return new Response(JSON.stringify(slotPayload()), { status: 200 });
    if (url.endsWith('/bookings') && init?.method === 'POST') {
      return new Response(JSON.stringify({
        message: 'private callback +14155550123 invalid',
        issues: [{ path: ['attendee', 'phoneNumber'], message: 'private value +14155550123 rejected' }],
      }), { status: 400 });
    }
    throw new Error('No booking should be created after a 400 response');
  };
  const result = await runTenantIntegrationTests({ ...baseInput, includeBookingTest: true }, {
    db: db.client,
    fetchImpl,
    now: () => new Date('2026-12-26T12:00:00.000Z'),
    geminiLiveWebSocketFactory: fakeGeminiLiveSttSocketFactory(),
  });
  const booking = result.results.find((row) => row.id === 'booking');
  assert.equal(booking?.status, 'failed');
  assert.match(booking?.message ?? '', /attendee\.phoneNumber/);
  assert.doesNotMatch(booking?.message ?? '', /private callback|\+14155550123/);
  assert.equal(result.cleanupRequired, false);
});

test('ambiguous Cal.com booking timeout requires cleanup by synthetic attendee email', async () => {
  const db = makeDb();
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const geminiResponse = geminiFetchResponse(url, init);
    if (geminiResponse) return geminiResponse;
    if (url.includes('/slots?')) return new Response(JSON.stringify(slotPayload()), { status: 200 });
    if (url.endsWith('/bookings') && init?.method === 'POST') {
      throw new DOMException('Connection lost after sending booking request', 'AbortError');
    }
    throw new Error('Unexpected request');
  };
  const result = await runTenantIntegrationTests({ ...baseInput, includeBookingTest: true }, {
    db: db.client,
    fetchImpl,
    now: () => new Date('2026-12-26T12:00:00.000Z'),
    geminiLiveWebSocketFactory: fakeGeminiLiveSttSocketFactory(),
  });
  const booking = result.results.find((row) => row.id === 'booking');
  assert.equal(booking?.status, 'failed');
  assert.equal(result.cleanupRequired, true);
  assert.match(booking?.message ?? '', /outcome is unknown/);
  assert.match(booking?.message ?? '', /counseldesk-integration-[0-9a-f-]+@example\.com/);
  assert.equal(booking?.details?.syntheticEmail !== undefined, true);
});

test('failed booking cancellation reports the booking UID for explicit cleanup', async () => {
  const db = makeDb();
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const geminiResponse = geminiFetchResponse(url, init);
    if (geminiResponse) return geminiResponse;
    if (url.includes('/slots?')) return new Response(JSON.stringify(slotPayload()), { status: 200 });
    if (url.endsWith('/bookings') && init?.method === 'POST') {
      return new Response(JSON.stringify({ data: { uid: 'synthetic-test-booking-456', status: 'accepted', start: '2026-12-28T14:00:00Z', end: '2026-12-28T14:30:00Z' } }), { status: 201 });
    }
    if (url.includes('/bookings/synthetic-test-booking-456/cancel')) return new Response(JSON.stringify({ message: 'cancellation rejected' }), { status: 503 });
    throw new Error('Unexpected request');
  };
  const result = await runTenantIntegrationTests({ ...baseInput, includeBookingTest: true }, {
    db: db.client,
    fetchImpl,
    now: () => new Date('2026-12-26T12:00:00.000Z'),
    geminiLiveWebSocketFactory: fakeGeminiLiveSttSocketFactory(),
  });
  const booking = result.results.find((row) => row.id === 'booking');
  assert.equal(result.ok, false);
  assert.equal(result.cleanupRequired, true);
  assert.match(booking?.message ?? '', /synthetic-test-booking-456/);
});
