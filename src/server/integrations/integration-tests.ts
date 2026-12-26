import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type { SupabaseClient } from '@supabase/supabase-js';
import { recordAppointment, updateAppointmentStatus } from './supabase.js';

type JsonRecord = Record<string, unknown>;
type TestStatus = 'passed' | 'failed' | 'skipped';

export interface IntegrationTestResult {
  id: 'supabase' | 'gemini' | 'cartesia' | 'cartesia_stt' | 'calcom' | 'booking';
  label: string;
  status: TestStatus;
  message: string;
  durationMs: number;
  details?: Record<string, string | number | boolean>;
}

export interface TenantIntegrationTestInput {
  tenantId: string;
  firmName: string;
  timeZone: string;
  receptionistConfig: JsonRecord;
  geminiApiKey?: string;
  cartesiaApiKey?: string;
  cartesiaVoiceId?: string;
  calcomApiKey?: string;
  includeBookingTest: boolean;
}

export interface TenantIntegrationTestOutput {
  runId: string;
  startedAt: string;
  finishedAt: string;
  ok: boolean;
  results: IntegrationTestResult[];
  cleanupRequired: boolean;
}

interface IntegrationTestDependencies {
  db: SupabaseClient;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  recordAppointmentImpl?: typeof recordAppointment;
  updateAppointmentStatusImpl?: typeof updateAppointmentStatus;
  sttWebSocketFactory?: CartesiaSttWebSocketFactory;
}

interface CalcomSlot {
  start: string;
  end: string;
}

interface CartesiaSttSocket {
  readyState: number;
  send(data: Buffer | string): void;
  close(): void;
  on(event: 'message', listener: (data: unknown) => void): this;
  on(event: 'error' | 'close', listener: (data?: unknown) => void): this;
}

type CartesiaSttWebSocketFactory = (
  url: string,
  options: { headers: Record<string, string>; handshakeTimeout: number },
) => CartesiaSttSocket;

const CALCOM_BASE_URL = 'https://api.cal.com/v2';
const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const CARTESIA_TTS_URL = 'https://api.cartesia.ai/tts/bytes';
const SAFE_CALCOM_FIELD_NAMES = new Set([
  'attendee', 'name', 'email', 'phoneNumber', 'timeZone', 'start',
  'eventTypeId', 'eventTypeSlug', 'username', 'teamSlug',
  'lengthInMinutes', 'bookingFieldsResponses', 'responses',
]);

function record(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonRecord
    : {};
}

function safeString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function elapsed(started: number): number {
  return Math.max(0, Math.round(performance.now() - started));
}

function asTestResult(
  id: IntegrationTestResult['id'],
  label: string,
  status: TestStatus,
  message: string,
  durationMs: number,
  details?: IntegrationTestResult['details'],
): IntegrationTestResult {
  return { id, label, status, message, durationMs, ...(details ? { details } : {}) };
}

function safeCalcomFieldPaths(payload: unknown): string[] {
  const found = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== 'object') return;
    const item = value as JsonRecord;
    for (const key of ['path', 'field', 'property']) {
      const raw = item[key];
      const parts = Array.isArray(raw)
        ? raw
        : typeof raw === 'string' ? raw.split('.') : [];
      const safe = parts.filter((part): part is string =>
        typeof part === 'string' && SAFE_CALCOM_FIELD_NAMES.has(part),
      );
      if (safe.length) found.add(safe.join('.'));
    }
    for (const key of ['issues', 'errors', 'details', 'validationErrors']) {
      if (key in item) visit(item[key]);
    }
  };
  visit(payload);
  return [...found].slice(0, 8);
}

function calcomSelector(config: JsonRecord): Record<string, string | number> | null {
  const rawId = config.event_type_id;
  const numericId = typeof rawId === 'number'
    ? rawId
    : typeof rawId === 'string' && /^\d+$/.test(rawId.trim()) ? Number(rawId.trim()) : null;
  if (numericId && Number.isSafeInteger(numericId) && numericId > 0) {
    return { eventTypeId: numericId };
  }
  const slug = safeString(config.event_type_slug);
  const username = safeString(config.username);
  const teamSlug = safeString(config.team_slug);
  if (slug && Boolean(username) !== Boolean(teamSlug)) {
    return {
      eventTypeSlug: slug,
      ...(username ? { username } : { teamSlug }),
    };
  }
  return null;
}

async function readJson(response: Response): Promise<JsonRecord> {
  try {
    return record(await response.json());
  } catch {
    return {};
  }
}

async function requestJson(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs = 15_000,
): Promise<{ response: Response; payload: JsonRecord }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      ...init,
      signal: controller.signal,
    });
    return { response, payload: await readJson(response) };
  } finally {
    clearTimeout(timeout);
  }
}

function calcomErrorMessage(response: Response, payload: JsonRecord): string {
  const fields = safeCalcomFieldPaths(payload);
  return fields.length
    ? `Cal.com returned HTTP ${response.status}; validation fields: ${fields.join(', ')}.`
    : `Cal.com returned HTTP ${response.status}.`;
}

function extractSlots(payload: JsonRecord, now: Date): CalcomSlot[] {
  const data = record(payload.data);
  const candidates: CalcomSlot[] = [];
  for (const bucket of Object.values(data)) {
    if (!Array.isArray(bucket)) continue;
    for (const item of bucket) {
      const slot = record(item);
      const start = safeString(slot.start);
      const end = safeString(slot.end);
      const startMs = Date.parse(start);
      const endMs = Date.parse(end);
      if (start && end && Number.isFinite(startMs) && Number.isFinite(endMs)
        && startMs >= now.getTime() && endMs > startMs) {
        candidates.push({ start, end });
      }
    }
  }
  return candidates.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
}

async function runSupabaseCheck(
  db: SupabaseClient,
  tenantId: string,
  runId: string,
): Promise<IntegrationTestResult> {
  const started = performance.now();
  const firm = await db.from('dentdesk_firm').select('id').eq('id', tenantId).maybeSingle();
  if (firm.error || !firm.data?.id) {
    return asTestResult('supabase', 'Firm database', 'failed',
      'Could not read the active firm workspace from its own Supabase project.', elapsed(started));
  }

  const marker = await db.from('dentdesk_audit_events').insert({
    event_type: 'integration_test_probe',
    details: { runId, check: 'supabase_read_write', tenantId },
  }).select('id').single();
  if (marker.error || !marker.data?.id) {
    return asTestResult('supabase', 'Firm database', 'failed',
      'The firm workspace is readable, but its audit table rejected a test write.', elapsed(started));
  }

  const readback = await db.from('dentdesk_audit_events')
    .select('id,event_type')
    .eq('id', marker.data.id)
    .maybeSingle();
  const cleanup = await db.from('dentdesk_audit_events').delete().eq('id', marker.data.id);
  if (readback.error || readback.data?.event_type !== 'integration_test_probe') {
    return asTestResult('supabase', 'Firm database', 'failed',
      'The test audit row was written but could not be verified.', elapsed(started));
  }
  if (cleanup.error) {
    return asTestResult('supabase', 'Firm database', 'failed',
      'The test row was verified, but it could not be removed from the audit table.', elapsed(started));
  }
  return asTestResult('supabase', 'Firm database', 'passed',
    'Firm workspace read, audit write, read-back and test-row cleanup all succeeded.', elapsed(started));
}

async function runGeminiCheck(
  apiKey: string,
  fetchImpl: typeof fetch,
): Promise<IntegrationTestResult> {
  const started = performance.now();
  const configuredModel = safeString(process.env.GEMINI_TEXT_MODEL) || 'gemini-3.5-flash-lite';
  const model = configuredModel.replace(/^models\//, '');
  try {
    const { response, payload } = await requestJson(
      fetchImpl,
      `${GEMINI_BASE_URL}/${encodeURIComponent(model)}:generateContent`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'Reply with exactly: CounselDesk integration check passed.' }] }],
          generationConfig: { maxOutputTokens: 32, temperature: 0 },
        }),
      },
      20_000,
    );
    if (!response.ok) {
      return asTestResult('gemini', 'Gemini reasoning', 'failed',
        `Gemini returned HTTP ${response.status}. Check the firm's saved key and model access.`,
        elapsed(started), { httpStatus: response.status });
    }
    const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
    const content = record(candidates[0]).content;
    const parts = Array.isArray(record(content).parts) ? record(content).parts as unknown[] : [];
    const generatedText = parts.map((part) => safeString(record(part).text)).join('').trim();
    if (!generatedText) {
      return asTestResult('gemini', 'Gemini reasoning', 'failed',
        'Gemini accepted the request but returned no text candidate.', elapsed(started));
    }
    return asTestResult('gemini', 'Gemini reasoning', 'passed',
      'Gemini completed a minimal generation request.', elapsed(started), { model });
  } catch (error) {
    return asTestResult('gemini', 'Gemini reasoning', 'failed',
      error instanceof Error && error.name === 'AbortError'
        ? 'Gemini did not respond within 20 seconds.'
        : 'Gemini could not be reached from the voice application.',
      elapsed(started));
  }
}

async function runCartesiaCheck(
  apiKey: string,
  voiceId: string,
  fetchImpl: typeof fetch,
): Promise<{ result: IntegrationTestResult; audio?: Uint8Array }> {
  const started = performance.now();
  if (!voiceId) {
    return {
      result: asTestResult('cartesia', 'Cartesia speech output', 'skipped',
        'A Cartesia voice ID is not configured for this firm.', elapsed(started)),
    };
  }
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20_000);
    let response: Response;
    try {
      response = await fetchImpl(CARTESIA_TTS_URL, {
        method: 'POST',
        headers: {
          'X-API-Key': apiKey,
          'Cartesia-Version': '2026-03-01',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model_id: 'sonic-3.6',
          transcript: 'CounselDesk integration check.',
          language: 'en',
          voice: { mode: 'id', id: voiceId },
          output_format: { container: 'raw', encoding: 'pcm_s16le', sample_rate: 16000 },
        }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }
    if (!response.ok) {
      return {
        result: asTestResult('cartesia', 'Cartesia speech output', 'failed',
          `Cartesia returned HTTP ${response.status}. Check the saved API key and voice ID.`,
          elapsed(started), { httpStatus: response.status }),
      };
    }
    const audio = new Uint8Array(await response.arrayBuffer());
    if (!audio.byteLength) {
      return {
        result: asTestResult('cartesia', 'Cartesia speech output', 'failed',
          'Cartesia accepted the request but returned an empty audio stream.', elapsed(started)),
      };
    }
    return {
      result: asTestResult('cartesia', 'Cartesia speech output', 'passed',
        'Cartesia generated a short synthetic PCM audio stream; the audio was kept only in memory for the STT check.',
        elapsed(started), { audioBytes: audio.byteLength }),
      audio,
    };
  } catch (error) {
    return {
      result: asTestResult('cartesia', 'Cartesia speech output', 'failed',
        error instanceof Error && error.name === 'AbortError'
          ? 'Cartesia did not respond within 20 seconds.'
          : 'Cartesia could not be reached from the voice application.',
        elapsed(started)),
    };
  }
}

async function runCartesiaSttCheck(
  apiKey: string,
  audio: Uint8Array | undefined,
  webSocketFactory?: CartesiaSttWebSocketFactory,
): Promise<IntegrationTestResult> {
  const started = performance.now();
  if (!audio?.byteLength) {
    return asTestResult('cartesia_stt', 'Cartesia Ink-2 speech recognition', 'skipped',
      'The TTS check did not produce synthetic audio, so STT was not exercised.', elapsed(started));
  }

  const params = new URLSearchParams({
    model: 'ink-2',
    encoding: 'pcm_s16le',
    sample_rate: '16000',
    turn_end_timeout_ms: '2800',
  });
  const url = `wss://api.cartesia.ai/stt/turns/websocket?${params.toString()}`;
  const createSocket = webSocketFactory ?? ((target, options) =>
    new WebSocket(target, options) as unknown as CartesiaSttSocket);

  return await new Promise<IntegrationTestResult>((resolve) => {
    let socket: CartesiaSttSocket | null = null;
    let finished = false;
    let connected = false;
    let sending = false;
    let offset = 0;
    let silenceChunks = 35; // Match the receptionist's 2.8-second Ink-2 turn-end timeout.
    const chunkBytes = 2_560; // 80 ms of 16 kHz, 16-bit mono PCM.
    const timeout = setTimeout(() => finish(
      'failed',
      'Cartesia Ink-2 did not complete the STT test within 20 seconds.',
    ), 20_000);

    const finish = (
      status: TestStatus,
      message: string,
      details?: Record<string, string | number | boolean>,
    ) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      try { socket?.close(); } catch { /* The socket may already be closed. */ }
      resolve(asTestResult('cartesia_stt', 'Cartesia Ink-2 speech recognition', status, message,
        elapsed(started), details));
    };

    const pumpAudio = () => {
      if (finished || !connected || sending) return;
      if (!socket) {
        finish('failed', 'Cartesia Ink-2 STT WebSocket was not initialized.');
        return;
      }
      sending = true;
      try {
        if (offset < audio.length) {
          const end = Math.min(audio.length, offset + chunkBytes);
          const chunk = Buffer.from(audio.subarray(offset, end));
          // Keep PCM frames aligned to 16-bit samples.
          socket.send(chunk.length % 2 === 0 ? chunk : chunk.subarray(0, chunk.length - 1));
          offset = end;
          sending = false;
          setTimeout(pumpAudio, 80);
          return;
        }
        if (silenceChunks > 0) {
          socket.send(Buffer.alloc(chunkBytes));
          silenceChunks -= 1;
          sending = false;
          setTimeout(pumpAudio, 80);
          return;
        }
        socket.send(JSON.stringify({ type: 'close' }));
        sending = false;
      } catch {
        finish('failed', 'Cartesia STT could not accept the synthetic audio stream.');
      }
    };

    try {
      socket = createSocket(url, {
        headers: {
          'X-API-Key': apiKey,
          'Cartesia-Version': '2026-03-01',
        },
        handshakeTimeout: 12_000,
      });
      socket.on('message', (raw) => {
        if (finished) return;
        let message: JsonRecord;
        try {
          const text = typeof raw === 'string'
            ? raw
            : Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? '');
          message = record(JSON.parse(text));
        } catch {
          return;
        }
        const type = safeString(message.type);
        if (type === 'connected') {
          connected = true;
          pumpAudio();
          return;
        }
        if (type === 'error') {
          const rawCode = safeString(message.error_code);
          const code = /^[a-z0-9_]{1,64}$/i.test(rawCode) ? rawCode : 'provider_error';
          finish('failed', `Cartesia Ink-2 STT returned provider error ${code}.`);
          return;
        }
        if (type === 'turn.end') {
          const transcript = safeString(message.transcript);
          if (!transcript) {
            finish('failed', 'Cartesia Ink-2 accepted the audio but returned an empty final transcript.');
            return;
          }
          finish('passed', 'Cartesia Ink-2 connected and transcribed the synthetic speech.', {
            transcriptChars: transcript.length,
            model: 'ink-2',
          });
        }
      });
      socket.on('error', () => finish('failed', 'Cartesia Ink-2 STT WebSocket connection failed.'));
      socket.on('close', () => {
        if (!finished) finish('failed', 'Cartesia Ink-2 closed the STT connection before returning a final transcript.');
      });
    } catch {
      finish('failed', 'Cartesia Ink-2 STT WebSocket could not be opened.');
    }
  });
}

async function runCalcomAvailabilityCheck(
  apiKey: string,
  selector: Record<string, string | number> | null,
  timeZone: string,
  fetchImpl: typeof fetch,
  now: Date,
): Promise<{ result: IntegrationTestResult; slot?: CalcomSlot }> {
  const started = performance.now();
  if (!selector) {
    return {
      result: asTestResult('calcom', 'Cal.com availability', 'failed',
        'The firm needs a valid event type ID, or an event slug with exactly one username/team slug.', elapsed(started)),
    };
  }
  const end = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
  const params = new URLSearchParams({
    ...Object.fromEntries(Object.entries(selector).map(([key, value]) => [key, String(value)])),
    start: now.toISOString(),
    end: end.toISOString(),
    timeZone,
    format: 'range',
  });
  try {
    const { response, payload } = await requestJson(
      fetchImpl,
      `${CALCOM_BASE_URL}/slots?${params.toString()}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'cal-api-version': '2024-09-04',
          Accept: 'application/json',
        },
      },
      15_000,
    );
    if (!response.ok || !payload.data || typeof payload.data !== 'object') {
      return {
        result: asTestResult('calcom', 'Cal.com availability', 'failed',
          response.ok ? 'Cal.com returned an incomplete availability response.' : calcomErrorMessage(response, payload),
          elapsed(started), { httpStatus: response.status }),
      };
    }
    const slots = extractSlots(payload, now);
    return {
      result: asTestResult('calcom', 'Cal.com availability', 'passed',
        slots.length
          ? `Cal.com returned ${slots.length} future bookable slot(s) in the next seven days.`
          : 'Cal.com responded successfully; no future openings were returned in the next seven days.',
        elapsed(started), { futureSlots: slots.length }),
      ...(slots[0] ? { slot: slots[0] } : {}),
    };
  } catch (error) {
    return {
      result: asTestResult('calcom', 'Cal.com availability', 'failed',
        error instanceof Error && error.name === 'AbortError'
          ? 'Cal.com did not respond within 15 seconds.'
          : 'Cal.com could not be reached from the voice application.',
        elapsed(started)),
    };
  }
}

async function runCalcomBookingRoundTrip(
  input: TenantIntegrationTestInput,
  selector: Record<string, string | number> | null,
  slot: CalcomSlot | undefined,
  dependencies: Required<Pick<IntegrationTestDependencies, 'fetchImpl' | 'recordAppointmentImpl' | 'updateAppointmentStatusImpl'>>,
): Promise<{ result: IntegrationTestResult; cleanupRequired: boolean }> {
  const started = performance.now();
  if (!selector) {
    return {
      result: asTestResult('booking', 'Cal.com booking round-trip', 'skipped',
        'Booking was skipped because the event type selector is invalid.', elapsed(started)),
      cleanupRequired: false,
    };
  }
  if (!slot) {
    return {
      result: asTestResult('booking', 'Cal.com booking round-trip', 'skipped',
        'Booking was skipped because Cal.com returned no future slot to test.', elapsed(started)),
      cleanupRequired: false,
    };
  }

  const uid = randomUUID();
  const syntheticName = 'CounselDesk Integration Test';
  const syntheticEmail = `counseldesk-integration-${uid}@example.com`;
  const syntheticPhone = '+14155550123';
  const start = new Date(slot.start);
  const end = new Date(slot.end);
  const durationMinutes = Math.round((end.getTime() - start.getTime()) / 60_000);
  if (!Number.isFinite(durationMinutes) || durationMinutes < 1 || durationMinutes > 1440) {
    return {
      result: asTestResult('booking', 'Cal.com booking round-trip', 'failed',
        'Cal.com returned a slot with an unsupported duration; no booking was attempted.', elapsed(started)),
      cleanupRequired: false,
    };
  }

  let bookingUid = '';
  let bookingRequestStarted = false;
  let providerCancelled = false;
  let dashboardSaved = false;
  let cancelError = false;
  const event = {
    ...selector,
    start: start.toISOString(),
    attendee: {
      name: syntheticName,
      email: syntheticEmail,
      phoneNumber: syntheticPhone,
      timeZone: input.timeZone,
      language: 'en',
    },
    lengthInMinutes: durationMinutes,
  };
  try {
    bookingRequestStarted = true;
    const create = await requestJson(
      dependencies.fetchImpl,
      `${CALCOM_BASE_URL}/bookings`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${input.calcomApiKey}`,
          'cal-api-version': '2026-02-25',
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(event),
      },
      20_000,
    );
    if (!create.response.ok) {
      return {
        result: asTestResult('booking', 'Cal.com booking round-trip', 'failed',
          calcomErrorMessage(create.response, create.payload), elapsed(started),
          { httpStatus: create.response.status }),
        cleanupRequired: false,
      };
    }
    bookingUid = safeString(record(create.payload.data).uid);
    const startsAt = safeString(record(create.payload.data).start) || start.toISOString();
    const endsAt = safeString(record(create.payload.data).end) || end.toISOString();
    if (!bookingUid) {
      return {
        result: asTestResult('booking', 'Cal.com booking round-trip', 'failed',
          `Cal.com accepted the test request but did not return a booking identifier. Search Cal.com for synthetic attendee ${syntheticEmail} and cancel any matching test booking.`,
          elapsed(started), { syntheticEmail }),
        cleanupRequired: true,
      };
    }

    await dependencies.recordAppointmentImpl({
      tenantId: input.tenantId,
      bookingUid,
      status: 'accepted',
      start: startsAt,
      end: endsAt,
      type: 'integration_test',
      name: syntheticName,
      email: syntheticEmail,
      phone: syntheticPhone,
    });
    dashboardSaved = true;
  } catch {
    // The finally block below always attempts provider cancellation if a UID was returned.
    if (!bookingUid) {
      return {
        result: asTestResult('booking', 'Cal.com booking round-trip', 'failed',
          bookingRequestStarted
            ? `The booking request's outcome is unknown because Cal.com did not return a booking ID. Immediately search Cal.com for synthetic attendee ${syntheticEmail} and cancel any matching test booking.`
            : 'The synthetic booking could not be prepared; no provider request was sent.',
          elapsed(started), bookingRequestStarted ? { syntheticEmail } : undefined),
        cleanupRequired: bookingRequestStarted,
      };
    }
  } finally {
    if (bookingUid) {
      try {
        const cancelled = await requestJson(
          dependencies.fetchImpl,
          `${CALCOM_BASE_URL}/bookings/${encodeURIComponent(bookingUid)}/cancel`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${input.calcomApiKey}`,
              'cal-api-version': '2026-02-25',
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            body: JSON.stringify({
              cancellationReason: 'CounselDesk automated integration test cleanup',
              cancelSubsequentBookings: false,
            }),
          },
          20_000,
        );
        providerCancelled = cancelled.response.ok;
      } catch {
        providerCancelled = false;
      }
      if (providerCancelled && dashboardSaved) {
        try {
          await dependencies.updateAppointmentStatusImpl(input.tenantId, bookingUid, 'cancelled');
        } catch {
          cancelError = true;
        }
      } else if (!providerCancelled) {
        cancelError = true;
      }
    }
  }

  if (!bookingUid) {
    return {
      result: asTestResult('booking', 'Cal.com booking round-trip', 'failed',
        'The booking was not created; no cleanup was required.', elapsed(started)),
      cleanupRequired: false,
    };
  }
  if (!providerCancelled) {
    return {
      result: asTestResult('booking', 'Cal.com booking round-trip', 'failed',
        `A synthetic booking was created but Cal.com did not confirm cancellation. Manually review booking ${bookingUid}.`,
        elapsed(started), { bookingUid }),
      cleanupRequired: true,
    };
  }
  if (!dashboardSaved || cancelError) {
    return {
      result: asTestResult('booking', 'Cal.com booking round-trip', 'failed',
        `Cal.com confirmed creation and cancellation, but the firm appointment record could not be fully verified. Review booking ${bookingUid} in the firm database.`,
        elapsed(started), { bookingUid, providerCancelled: true }),
      cleanupRequired: false,
    };
  }
  return {
    result: asTestResult('booking', 'Cal.com booking round-trip', 'passed',
      'A synthetic consultation was created, recorded in the firm database, cancelled at Cal.com and marked cancelled in the dashboard.',
      elapsed(started), { bookingUid, providerCancelled: true, dashboardSaved: true }),
    cleanupRequired: false,
  };
}

export async function runTenantIntegrationTests(
  input: TenantIntegrationTestInput,
  dependencies: IntegrationTestDependencies,
): Promise<TenantIntegrationTestOutput> {
  const startedAt = new Date().toISOString();
  const runId = randomUUID();
  const now = (dependencies.now ?? (() => new Date()))();
  const fetchImpl = dependencies.fetchImpl ?? fetch;
  const results: IntegrationTestResult[] = [];
  let cleanupRequired = false;

  try {
    results.push(await runSupabaseCheck(dependencies.db, input.tenantId, runId));
  } catch {
    results.push(asTestResult('supabase', 'Firm database', 'failed',
      'The active firm database could not be reached for the read/write check.', 0));
  }

  if (input.geminiApiKey) {
    results.push(await runGeminiCheck(input.geminiApiKey, fetchImpl));
  } else {
    results.push(asTestResult('gemini', 'Gemini reasoning', 'skipped',
      'No Gemini API key is configured for this firm.', 0));
  }

  if (input.cartesiaApiKey) {
    const tts = await runCartesiaCheck(input.cartesiaApiKey, input.cartesiaVoiceId ?? '', fetchImpl);
    results.push(tts.result);
    results.push(await runCartesiaSttCheck(
      input.cartesiaApiKey,
      tts.audio,
      dependencies.sttWebSocketFactory,
    ));
  } else {
    results.push(asTestResult('cartesia', 'Cartesia speech output', 'skipped',
      'No Cartesia API key is configured for this firm.', 0));
    results.push(asTestResult('cartesia_stt', 'Cartesia Ink-2 speech recognition', 'skipped',
      'No Cartesia API key is configured for this firm.', 0));
  }

  let selectedSlot: CalcomSlot | undefined;
  let selector: Record<string, string | number> | null = null;
  if (input.calcomApiKey) {
    const config = record(input.receptionistConfig.calcom);
    selector = calcomSelector(config);
    const calcom = await runCalcomAvailabilityCheck(
      input.calcomApiKey,
      selector,
      input.timeZone,
      fetchImpl,
      now,
    );
    results.push(calcom.result);
    selectedSlot = calcom.slot;
  } else {
    results.push(asTestResult('calcom', 'Cal.com availability', 'skipped',
      'No Cal.com API key is configured for this firm.', 0));
  }

  if (input.includeBookingTest) {
    if (!input.calcomApiKey) {
      results.push(asTestResult('booking', 'Cal.com booking round-trip', 'skipped',
        'Booking was skipped because Cal.com is not configured.', 0));
    } else {
      const booking = await runCalcomBookingRoundTrip(input, selector, selectedSlot, {
        fetchImpl,
        recordAppointmentImpl: dependencies.recordAppointmentImpl ?? recordAppointment,
        updateAppointmentStatusImpl: dependencies.updateAppointmentStatusImpl ?? updateAppointmentStatus,
      });
      results.push(booking.result);
      cleanupRequired = booking.cleanupRequired;
    }
  }

  // Keep one non-sensitive completion marker in the active firm's own database.
  try {
    const marker = await dependencies.db.from('dentdesk_audit_events').insert({
      event_type: 'integration_test_run',
      details: {
        runId,
        completedAt: new Date().toISOString(),
        results: results.map((item) => ({
          id: item.id,
          status: item.status,
          durationMs: item.durationMs,
        })),
        cleanupRequired,
        cleanupBookingUids: results
          .filter((item) => item.id === 'booking' && item.details?.bookingUid)
          .map((item) => item.details!.bookingUid),
        cleanupSyntheticEmails: results
          .filter((item) => item.id === 'booking' && item.details?.syntheticEmail)
          .map((item) => item.details!.syntheticEmail),
      },
    });
    if (marker.error) {
      results.push(asTestResult('supabase', 'Firm test audit', 'failed',
        'Provider checks finished, but the run summary could not be saved in this firm database.', 0));
    }
  } catch {
    results.push(asTestResult('supabase', 'Firm test audit', 'failed',
      'Provider checks finished, but the run summary could not be saved in this firm database.', 0));
  }

  const finishedAt = new Date().toISOString();
  const bookingCheck = results.find((item) => item.id === 'booking');
  const requestedBookingPassed = !input.includeBookingTest || bookingCheck?.status === 'passed';

  return {
    runId,
    startedAt,
    finishedAt,
    ok: results.every((item) => item.status !== 'failed')
      && requestedBookingPassed
      && !cleanupRequired,
    results,
    cleanupRequired,
  };
}
