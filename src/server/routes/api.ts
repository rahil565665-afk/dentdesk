import type {} from '../express.js';
import { randomUUID } from 'node:crypto';
import { Router, type Request } from 'express';
import { decodeJwt, jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';
import { asyncRoute, HttpError, parseBody, safeErrorMessage } from '../http.js';
import { requirePlatformAdmin, requireTenantRole, requireUser } from '../auth/authorization.js';
import { assertTrustedOrigin, login, logout } from '../auth/passcode.js';
import {
  createCompany,
  deleteCompany,
  createCallLog,
  getCompany,
  getUsageSummary,
  listRecentCalls,
  insertVoiceDiagnosticEvents,
  listVoiceDiagnosticEvents,
  recordAppointment,
  recordReschedule,
  updateAgentCallLog,
  updateAppointmentStatus,
  updateCompany,
  updateIntegrationStatus,
  type ManagedCompany,
} from '../integrations/supabase.js';
import { assertServerConfig, voiceTokenSigningKeyHex } from '../config.js';
import {
  applyTenantMigrations,
  connectTenantSupabase,
  discoverExistingTenantWorkspace,
  disconnectTenantSupabase,
  getTenantSupabaseStatus,
  getTenantSupabase,
  getTenantSupabaseConnectionCookie,
  getTenantRegistrySnapshot,
  saveTenantRegistrySnapshot,
  getTenantIntegrationSecret,
  isVoiceDatabaseSchemaReady,
  upgradeTenantSupabaseSchema,
  saveTenantIntegrationSecret,
} from '../integrations/tenant-supabase.js';
import { deleteTenantRegistryEntry, listTenantRegistryIds, verifyTenantRegistryConnection } from '../integrations/tenant-registry.js';
import { calcomIntegrationStatus, cartesiaIntegrationStatus, type ProviderIntegrationStatus } from '../integrations/provider-status.js';
import { runTenantIntegrationTests } from '../integrations/integration-tests.js';

export const apiRouter = Router();

function tenantId(req: Request): string {
  const value = req.params.tenantId;
  return Array.isArray(value) ? value[0] ?? '' : String(value ?? '');
}

function nestedRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function configuredStatus(company: ManagedCompany, provider: string): ProviderIntegrationStatus {
  const entry = company.integration_status?.[provider];
  return entry ?? { configured: false };
}

async function assertAgentBridge(req: Request): Promise<string> {
  const authorization = req.header('authorization') ?? '';
  const match = /^Bearer ([A-Za-z0-9._-]{32,4096})$/.exec(authorization);
  if (!match) throw new HttpError(401, 'Agent authorization is required.');
  let tenantIdFromToken = '';
  try {
    const unverified = decodeJwt(match[1]!);
    tenantIdFromToken = typeof unverified.tenantId === 'string' ? unverified.tenantId : '';
  } catch {
    throw new HttpError(401, 'Agent authorization is invalid.');
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(tenantIdFromToken)) {
    throw new HttpError(401, 'Agent authorization is invalid.');
  }
  try {
    const { payload } = await jwtVerify(match[1]!, new TextEncoder().encode(voiceTokenSigningKeyHex(tenantIdFromToken)), { algorithms: ['HS256'] });
    if (payload.tenantId !== tenantIdFromToken || payload.purpose !== 'agent_bridge') throw new Error('claims');
  } catch {
    throw new HttpError(401, 'Agent authorization is invalid or expired.');
  }
  return tenantIdFromToken;
}


const voiceDiagnosticEventSchema = z.object({
  sessionId: z.string().regex(/^[a-f0-9]{16}$/i),
  at: z.string().datetime({ offset: true }),
  stage: z.enum([
    'session_initialized', 'pipeline_ready', 'client_ready',
    'text_input_received', 'text_input_queued', 'text_input_rejected',
    'llm_context_dispatched', 'llm_completion_timeout', 'pipeline_error',
    'assistant_response_started', 'assistant_response_stopped',
    'function_call_started', 'function_call_stopped',
    'calendar_request_rejected', 'websocket_disconnected', 'session_finished',
    'client_runtime_error', 'stt_provider_connected', 'stt_provider_disconnected',
    'stt_provider_error', 'stt_provider_failover',
    'tts_provider_connected', 'tts_provider_disconnected',
    'tts_provider_error', 'tts_provider_failover',
    'audio_ingress_stalled', 'audio_ingress_restored',
  ]),
  severity: z.enum(['info', 'warning', 'error']),
  code: z.string().regex(/^[a-z0-9_]{1,64}$/).optional(),
  provider: z.enum(['gemini', 'cartesia', 'calcom', 'transport', 'unknown']).optional(),
  processor: z.string().regex(/^[A-Za-z0-9_]{1,64}$/).optional(),
  fatal: z.boolean().optional(),
  durationMs: z.number().int().min(0).max(300_000).optional(),
  count: z.number().int().min(0).max(1_000).optional(),
  charCount: z.number().int().min(0).max(20_000).optional(),
  mode: z.enum(['native', 'cartesia']).optional(),
  textOnly: z.boolean().optional(),
}).strict();

const agentAppointmentSchema = z.object({
  bookingUid: z.string().trim().regex(/^[A-Za-z0-9_-]{6,128}$/),
  status: z.enum(['accepted', 'pending', 'awaiting_host', 'cancelled', 'rescheduled', 'rejected', 'unknown']),
  startsAt: z.string().datetime({ offset: true }),
  endsAt: z.string().datetime({ offset: true }).nullable().optional(),
  appointmentType: z.string().trim().min(1).max(160),
  attendeeName: z.string().trim().min(1).max(160),
  attendeeEmail: z.string().trim().email().max(254).optional(),
  attendeePhone: z.string().trim().regex(/^\+[1-9]\d{7,14}$/).optional(),
  callId: z.string().uuid().nullable().optional(),
}).strict();

apiRouter.get('/agent/clinic-config', asyncRoute(async (req, res) => {
  const id = await assertAgentBridge(req);
  const company = await getCompany(id);
  if (!company.is_active) throw new HttpError(403, "This firm's intake assistant is inactive.");
  const [gemini, cartesia, calcom] = await Promise.all([
    getTenantIntegrationSecret(id, 'gemini'),
    getTenantIntegrationSecret(id, 'cartesia'),
    getTenantIntegrationSecret(id, 'calcom'),
  ]);
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    id: company.id,
    name: company.name,
    firm_name: company.name,
    business_type: company.business_type,
    timezone: company.timezone,
    receptionist_config: { ...company.receptionist_config, firm_name: company.name, clinic_name: company.name },
    // The endpoint is accessible only with a short-lived tenant-scoped agent bridge JWT.
    // These keys are never sent to the browser and are held only for the active voice session.
    provider_credentials: {
      gemini_api_key: gemini?.apiKey || process.env.GEMINI_API_KEY || '',
      cartesia_api_key: cartesia?.apiKey || process.env.CARTESIA_API_KEY || '',
      calcom_api_key: calcom?.apiKey || process.env.CALCOM_API_KEY || '',
    },
  });
}));


apiRouter.post('/agent/voice-diagnostics', asyncRoute(async (req, res) => {
  const id = await assertAgentBridge(req);
  const input = parseBody(z.object({
    events: z.array(voiceDiagnosticEventSchema).min(1).max(80),
  }).strict(), req.body);
  const saved = await insertVoiceDiagnosticEvents(id, input.events);
  res.status(201).json({ ok: true, saved });
}));

apiRouter.post('/agent/call-logs', asyncRoute(async (req, res) => {
  const id = await assertAgentBridge(req);
  const callId = await createCallLog(id, null, 'browser');
  res.status(201).json({ callId });
}));

apiRouter.patch('/agent/call-logs/:callId', asyncRoute(async (req, res) => {
  const id = await assertAgentBridge(req);
  const callId = typeof req.params.callId === 'string' ? req.params.callId : '';
  if (!z.string().uuid().safeParse(callId).success) throw new HttpError(400, 'Call identifier is invalid.');
  const fields = parseBody(z.object({
    ended_at: z.string().trim().max(40).refine((value) => Number.isFinite(Date.parse(value))).optional(),
    status: z.enum(['completed', 'error', 'transfer_requested']).optional(),
    transfer_requested: z.boolean().optional(),
    transfer_reason: z.string().trim().max(250).nullable().optional(),
  }).strict().refine((value) => Object.keys(value).length > 0), req.body);
  await updateAgentCallLog(id, callId, fields);
  res.json({ ok: true });
}));

apiRouter.post('/agent/appointments', asyncRoute(async (req, res) => {
  const id = await assertAgentBridge(req);
  const input = parseBody(agentAppointmentSchema, req.body);
  await recordAppointment({
    tenantId: id,
    bookingUid: input.bookingUid,
    status: input.status,
    start: input.startsAt,
    end: input.endsAt ?? undefined,
    type: input.appointmentType,
    name: input.attendeeName,
    email: input.attendeeEmail,
    phone: input.attendeePhone,
    callId: input.callId ?? undefined,
  });
  res.status(201).json({ ok: true });
}));

apiRouter.patch('/agent/appointments/:bookingUid', asyncRoute(async (req, res) => {
  const id = await assertAgentBridge(req);
  const bookingUid = typeof req.params.bookingUid === 'string' ? req.params.bookingUid : '';
  if (!/^[A-Za-z0-9_-]{6,128}$/.test(bookingUid)) throw new HttpError(400, 'Booking identifier is invalid.');
  const input = parseBody(z.object({ status: z.enum(['accepted', 'pending', 'awaiting_host', 'cancelled', 'rescheduled', 'rejected', 'unknown']) }).strict(), req.body);
  await updateAppointmentStatus(id, bookingUid, input.status);
  res.json({ ok: true });
}));

apiRouter.post('/agent/appointments/reschedule', asyncRoute(async (req, res) => {
  const id = await assertAgentBridge(req);
  const input = parseBody(z.object({
    oldBookingUid: z.string().trim().regex(/^[A-Za-z0-9_-]{6,128}$/),
    newBookingUid: z.string().trim().regex(/^[A-Za-z0-9_-]{6,128}$/).nullable(),
    startsAt: z.string().datetime({ offset: true }),
    endsAt: z.string().datetime({ offset: true }).nullable().optional(),
    callId: z.string().uuid().nullable().optional(),
  }).strict(), req.body);
  await recordReschedule(id, input.oldBookingUid, input.newBookingUid ?? undefined, input.startsAt, input.endsAt ?? undefined, input.callId ?? undefined);
  res.json({ ok: true });
}));

apiRouter.get('/health', asyncRoute(async (_req: Request, res: import('express').Response) => {
  try {
    assertServerConfig();
    await verifyTenantRegistryConnection();
    res.json({ ok: true, service: 'counseldesk-dashboard', configurationReady: true, sharedDirectoryReady: true });
  } catch {
    res.status(503).json({ ok: false, service: 'counseldesk-dashboard', configurationReady: false, sharedDirectoryReady: false });
  }
}));

apiRouter.get('/session', asyncRoute(async (req, res) => {
  if (!req.user) return res.json({ authenticated: false, user: null });
  const user = await requireUser(req);
  res.json({ authenticated: true, user: { id: user.id, email: user.email, name: user.display_name, isPlatformAdmin: user.is_platform_admin } });
}));

apiRouter.post('/auth/login', asyncRoute(async (req, res) => { await login(req, res); }));
apiRouter.post('/auth/logout', asyncRoute(async (req, res) => { logout(req, res); }));

const legacyDirectoryEntrySchema = z.object({
  id: z.string().uuid(),
  slug: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(160),
  business_type: z.string().trim().min(1).max(80),
  is_active: z.boolean(),
  timezone: z.string().trim().min(1).max(80),
  receptionist_config: z.record(z.string(), z.unknown()),
  integration_status: z.record(z.string(), z.unknown()).optional(),
}).strict();

/** Import the pre-registry browser directory once, then serve all devices from the shared registry. */
apiRouter.post('/tenants/migrate-local', asyncRoute(async (req, res) => {
  await requirePlatformAdmin(req);
  const input = parseBody(z.object({ entries: z.array(legacyDirectoryEntrySchema).max(200) }).strict(), req.body);
  for (const entry of input.entries) {
    const id = entry.id.toLowerCase();
    // Never let an old browser cache overwrite a profile already stored centrally.
    // The per-firm database remains authoritative for connected workspaces.
    if (await getTenantRegistrySnapshot(id)) continue;
    // The caller's legacy cookies are path-scoped to each individual firm URL.
    // This request cannot receive them; the client follows with one GET per firm
    // so the correct cookie is sent and migrated by loadTenantConnectionRecord().
    await saveTenantRegistrySnapshot(id, { ...entry, id });
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, importedProfiles: input.entries.length });
}));

/** The authenticated global directory is sourced from durable server-side storage, never localStorage. */
apiRouter.get('/tenants', asyncRoute(async (req, res) => {
  await requirePlatformAdmin(req);
  const ids = await listTenantRegistryIds();
  const tenants = await Promise.all(ids.map(async (id) => {
    try {
      const company = await getCompany(id);
      return { ...company, connectionStatus: 'connected' as const };
    } catch {
      const snapshot = await getTenantRegistrySnapshot(id);
      if (snapshot) return { ...snapshot, connectionStatus: 'disconnected' as const };
      return {
        id,
        slug: `firm-${id.slice(0, 8)}`,
        name: `Firm ${id.slice(0, 8)}`,
        business_type: 'law_firm',
        is_active: false,
        timezone: 'America/New_York',
        receptionist_config: { firm_name: `Firm ${id.slice(0, 8)}`, profile_needs_setup: true },
        connectionStatus: 'disconnected' as const,
      };
    }
  }));
  res.setHeader('Cache-Control', 'no-store');
  res.json({ tenants });
}));

const createTenantSchema = z.object({
  name: z.string().trim().min(1).max(160),
  slug: z.string().trim().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80),
  timezone: z.string().trim().min(1).max(80).refine((value) => { try { new Intl.DateTimeFormat('en-US', { timeZone: value }); return true; } catch { return false; } }, 'Use a valid IANA time zone.'),
  receptionist_config: z.object({
    firm_name: z.string().trim().min(1).max(160),
    practice_areas: z.array(z.string().trim().min(1).max(120)).max(30),
    jurisdictions: z.array(z.string().trim().min(1).max(120)).max(30),
    greeting: z.string().trim().min(1).max(800),
    knowledge_base: z.string().trim().min(1).max(16000),
    voice_output_mode: z.enum(['native', 'cartesia']).optional(),
    working_hours: z.record(z.string(), z.object({ enabled: z.boolean(), start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/) }).refine((hours) => !hours.enabled || hours.start < hours.end, 'Closing time must be after opening time.')).optional(),
  }).strict(),
  integrations: z.object({
    geminiApiKey: z.string().trim().max(4096),
    cartesiaApiKey: z.string().trim().max(4096),
    cartesiaVoiceId: z.string().trim().max(256),
    calcomApiKey: z.string().trim().max(4096),
    calcomEventTypeId: z.number().int().positive().nullable(),
    calcomEventTypeSlug: z.string().trim().max(160),
    calcomUsername: z.string().trim().max(160),
    calcomTeamSlug: z.string().trim().max(160),
    supabaseUrl: z.string().trim().min(1).max(300),
    supabaseSecretKey: z.string().min(1).max(3000),
    supabaseManagementToken: z.string().trim().max(512).optional(),
  }).strict(),
}).strict();

apiRouter.post('/tenants/connect-existing', asyncRoute(async (req, res) => {
  await requirePlatformAdmin(req);
  const input = parseBody(z.object({
    url: z.string().trim().min(1).max(300),
    secretKey: z.string().min(1).max(3000),
    managementToken: z.string().trim().max(512).optional(),
  }).strict(), req.body);
  await applyTenantMigrations(input.url, input.secretKey, input.managementToken ?? '');
  const discovered = await discoverExistingTenantWorkspace(input.url, input.secretKey);
  await connectTenantSupabase(discovered.tenantId, input.url, input.secretKey, req, res);
  const tenant = await getCompany(discovered.tenantId);
  await saveTenantRegistrySnapshot(discovered.tenantId, tenant as unknown as Record<string, unknown>);
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    tenant,
    supabase: {
      configured: true,
      projectRef: discovered.projectRef,
      schemaVersion: discovered.schemaVersion,
      lastVerifiedAt: new Date().toISOString(),
    },
  });
}));

apiRouter.post('/tenants', asyncRoute(async (req, res) => {
  // The request carries this firm's Supabase secret and a one-time Management API token.
  res.setHeader('Cache-Control', 'no-store');
  await requirePlatformAdmin(req);
  const input = parseBody(createTenantSchema, req.body);
  const integration = input.integrations;
  const geminiApiKey = integration.geminiApiKey || process.env.GEMINI_API_KEY?.trim() || '';
  const cartesiaApiKey = integration.cartesiaApiKey || process.env.CARTESIA_API_KEY?.trim() || '';
  const cartesiaVoiceId = integration.cartesiaVoiceId || process.env.CARTESIA_VOICE_ID?.trim() || '';
  const calcomApiKey = integration.calcomApiKey || process.env.CALCOM_API_KEY?.trim() || '';
  // Migration authority is always supplied per firm, never inherited from a shared Vercel env var.
  const supabaseManagementToken = integration.supabaseManagementToken?.trim() ?? '';
  const voiceOutputMode = input.receptionist_config.voice_output_mode ?? 'native';
  if (!geminiApiKey) throw new HttpError(400, 'A Gemini API key is required for conversation reasoning.');
  if (voiceOutputMode === 'cartesia' && (!cartesiaApiKey || !cartesiaVoiceId)) {
    throw new HttpError(400, 'Cartesia mode requires both a Cartesia API key and a Cartesia voice ID. Select Gemini mode or provide both.');
  }
  const hasEventId = integration.calcomEventTypeId !== null;
  const hasEventSlug = Boolean(integration.calcomEventTypeSlug);
  if ((hasEventId && hasEventSlug) || (hasEventSlug && Boolean(integration.calcomUsername) === Boolean(integration.calcomTeamSlug))) {
    throw new HttpError(400, 'Use a numeric Cal.com event type ID, or a slug with exactly one username or team slug.');
  }

  // Provision the database schema before discovery. A Supabase project secret key
  // can access tables but cannot create them; this one-time Management API token
  // is used only to apply the three fixed, versioned CounselDesk migrations.
  await applyTenantMigrations(
    integration.supabaseUrl,
    integration.supabaseSecretKey,
    supabaseManagementToken,
  );

  // This is a NEW firm, so it must receive a fresh tenant ID and must not
  // invoke legacy-ID recovery. That recovery belongs only to Connect existing:
  // it intentionally rejects a shared/legacy project with multiple old IDs.
  // createCompany below checks the authoritative dentdesk_firm table and
  // refuses a second workspace. Historic call/appointment rows are left
  // untouched and remain isolated because all operational access is tenant-ID scoped.

  const id = randomUUID();
  const receptionistConfig: Record<string, unknown> = {
    firm_name: input.name,
    clinic_name: input.name,
    practice_areas: input.receptionist_config.practice_areas,
    jurisdictions: input.receptionist_config.jurisdictions,
    greeting: input.receptionist_config.greeting,
    knowledge_base: input.receptionist_config.knowledge_base,
    voice_output_mode: voiceOutputMode,
    working_hours: input.receptionist_config.working_hours ?? {},
    faqs: [],
    transfer_enabled: true,
    cartesia: { voice_id: cartesiaVoiceId },
    calcom: {
      event_type_id: integration.calcomEventTypeId,
      event_type_slug: integration.calcomEventTypeSlug || null,
      username: integration.calcomUsername || null,
      team_slug: integration.calcomTeamSlug || null,
    },
  };

  let connectionEstablished = false;
  try {
    const supabase = await connectTenantSupabase(id, integration.supabaseUrl, integration.supabaseSecretKey, req, res);
    connectionEstablished = true;
    const company = await createCompany({
      id,
      slug: input.slug,
      name: input.name,
      businessType: 'law_firm',
      timezone: input.timezone,
      receptionistConfig,
    });

    if (geminiApiKey) await saveTenantIntegrationSecret(id, 'gemini', { apiKey: geminiApiKey });
    if (cartesiaApiKey) await saveTenantIntegrationSecret(id, 'cartesia', { apiKey: cartesiaApiKey });
    if (calcomApiKey) await saveTenantIntegrationSecret(id, 'calcom', { apiKey: calcomApiKey });

    const updatedAt = new Date().toISOString();
    const hasCalcomSelector = hasEventId || (hasEventSlug && Boolean(integration.calcomUsername || integration.calcomTeamSlug));
    const integrationStatus = {
      gemini: { configured: Boolean(geminiApiKey), apiKeyConfigured: Boolean(geminiApiKey), updatedAt, note: 'Gemini credentials are encrypted in this firm’s own Supabase project.' },
      cartesia: {
        configured: Boolean(cartesiaApiKey && cartesiaVoiceId),
        apiKeyConfigured: Boolean(cartesiaApiKey),
        voiceIdConfigured: Boolean(cartesiaVoiceId),
        updatedAt,
        note: cartesiaApiKey && cartesiaVoiceId ? 'Cartesia Ink and Sonic are configured for this firm.' : 'Not configured; use Gemini mode or add a Cartesia key and voice ID.',
      },
      calcom: {
        configured: Boolean(calcomApiKey && hasCalcomSelector),
        apiKeyConfigured: Boolean(calcomApiKey),
        selectorConfigured: hasCalcomSelector,
        updatedAt,
        note: calcomApiKey && hasCalcomSelector ? 'Cal.com credentials and event selector are configured.' : 'Optional; configure an API key and event selector to enable scheduling.',
      },
      supabase: { configured: true, updatedAt, note: 'This firm’s own Supabase project is verified and connected.' },
      twilio: { configured: false, note: 'Phone transport is not implemented or enabled.' },
    };
    const tenant = await updateCompany(id, { integration_status: integrationStatus });
    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json({ tenant: { ...tenant, supabase: { configured: true, projectRef: supabase.projectRef, schemaVersion: supabase.schemaVersion, lastVerifiedAt: supabase.lastVerifiedAt } } });
  } catch (error) {
    // The project was proven empty before this random ID was issued. Remove any
    // workspace/credential rows that may have committed before a later write failed.
    let registryEntryRemoved = false;
    if (connectionEstablished) {
      try {
        await deleteCompany(id);
        registryEntryRemoved = true;
      } catch (cleanupError) {
        console.error('[tenant-provisioning] rollback incomplete', {
          tenantId: id,
          errorType: cleanupError instanceof Error ? cleanupError.name : 'UnknownError',
        });
      }
    }
    await disconnectTenantSupabase(id, req, res);
    if (registryEntryRemoved || !connectionEstablished) await deleteTenantRegistryEntry(id);
    throw error;
  }
}));

apiRouter.get('/tenants/:tenantId', asyncRoute(async (req, res) => {
  const id = tenantId(req);
  await requireTenantRole(req, id);
  res.json({ tenant: await getCompany(id) });
}));

const receptionistConfigSchema = z.object({
  firm_name: z.string().trim().max(160).optional(),
  clinic_name: z.string().trim().max(120).optional(),
  practice_areas: z.array(z.string().trim().min(1).max(120)).max(30).optional(),
  jurisdictions: z.array(z.string().trim().min(1).max(120)).max(30).optional(),
  greeting: z.string().trim().min(1).max(800).optional(),
  knowledge_base: z.string().trim().max(16000).optional(),
  voice_output_mode: z.enum(['native', 'cartesia']).optional(),
  working_hours: z.record(z.string(), z.object({ enabled: z.boolean(), start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/) }).refine((hours) => !hours.enabled || hours.start < hours.end, 'Closing time must be after opening time.')).optional(),
  faqs: z.array(z.object({ question: z.string().trim().min(1).max(300), answer: z.string().trim().min(1).max(2000) })).max(50).optional(),
  transfer_enabled: z.boolean().optional(),
  cartesia: z.object({ voice_id: z.string().trim().max(256).nullable().optional() }).optional(),
  calcom: z.object({
    event_type_id: z.number().int().positive().nullable().optional(),
    event_type_slug: z.string().trim().max(160).nullable().optional(),
    username: z.string().trim().max(160).nullable().optional(),
    team_slug: z.string().trim().max(160).nullable().optional(),
  }).optional(),
}).passthrough();

apiRouter.patch('/tenants/:tenantId', asyncRoute(async (req, res) => {
  const id = tenantId(req);
  await requireTenantRole(req, id, ['owner', 'manager']);
  const schema = z.object({
    name: z.string().trim().min(1).max(160).optional(),
    business_type: z.enum(['law_firm', 'water_leak_repair']).optional(),
    timezone: z.string().trim().min(1).max(80).refine((value) => { try { new Intl.DateTimeFormat('en-US', { timeZone: value }); return true; } catch { return false; } }, 'Use a valid IANA time zone.').optional(),
    is_active: z.boolean().optional(),
    receptionist_config: receptionistConfigSchema.optional(),
  }).strict();
  const changes = parseBody(schema, req.body);
  const current = await getCompany(id);
  if (changes.receptionist_config?.voice_output_mode === 'cartesia' && !configuredStatus(current, 'cartesia').configured) {
    throw new HttpError(409, 'Configure a Cartesia API key and voice ID in Provider Connections before switching this firm to Cartesia mode.');
  }
  res.json({ tenant: await updateCompany(id, changes) });
}));

apiRouter.get('/tenants/:tenantId/supabase', asyncRoute(async (req, res) => {
  const id = tenantId(req);
  await requireTenantRole(req, id);
  const status = await getTenantSupabaseStatus(id);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ supabase: status });
}));

apiRouter.put('/tenants/:tenantId/supabase', asyncRoute(async (req, res) => {
  const id = tenantId(req);
  await requireTenantRole(req, id, ['owner']);
  const input = parseBody(z.object({
    url: z.string().trim().min(1).max(300),
    secretKey: z.string().min(1).max(3000),
    managementToken: z.string().trim().max(512).optional(),
    workspace: z.object({
      id: z.string().uuid(),
      slug: z.string().trim().min(1).max(80),
      name: z.string().trim().min(1).max(160),
      business_type: z.string().trim().min(1).max(80),
      is_active: z.boolean(),
      timezone: z.string().trim().min(1).max(80),
      receptionist_config: z.record(z.string(), z.unknown()),
      integration_status: z.record(z.string(), z.unknown()).optional(),
    }).strict(),
  }).strict(), req.body);
  if (input.workspace.id !== id) throw new HttpError(400, 'The workspace metadata does not match the clinic being reconnected.');

  let previousCompany: ManagedCompany | null = null;
  try { previousCompany = await getCompany(id); } catch { /* Reconnection can restore a firm that was not reachable through the old shared connection. */ }
  await applyTenantMigrations(input.url, input.secretKey, input.managementToken ?? '');
  const status = await connectTenantSupabase(id, input.url, input.secretKey, req, res);
  const db = await getTenantSupabase(id);
  const existing = await db.from('dentdesk_firm').select('id').eq('id', id).maybeSingle();
  if (existing.error) throw new HttpError(503, 'Could not check the workspace record in the newly connected Supabase project.');
  if (!existing.data) {
    const sharedSnapshot = await getTenantRegistrySnapshot(id);
    const source = previousCompany ?? (sharedSnapshot as unknown as ManagedCompany | null) ?? input.workspace as ManagedCompany;
    await createCompany({
      id,
      slug: source.slug,
      name: source.name,
      businessType: source.business_type,
      timezone: source.timezone,
      receptionistConfig: previousCompany || sharedSnapshot
        ? source.receptionist_config
        : { ...source.receptionist_config, profile_needs_setup: true },
    });
    await updateCompany(id, { integration_status: source.integration_status ?? {} });
  }
  const currentCompany = await getCompany(id);
  await saveTenantRegistrySnapshot(id, currentCompany as unknown as Record<string, unknown>);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, supabase: status, message: 'This firm’s own Supabase project is connected. Its encrypted connection is saved in the shared registry for all authorized devices.' });
}));


apiRouter.post('/tenants/:tenantId/supabase/upgrade-schema', asyncRoute(async (req, res) => {
  const id = tenantId(req);
  await requireTenantRole(req, id, ['owner']);
  const input = parseBody(z.object({
    managementToken: z.string().trim().min(1).max(512),
  }).strict(), req.body);
  const result = await upgradeTenantSupabaseSchema(id, input.managementToken, req, res);
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    schemaVersion: result.schemaVersion,
    projectRef: result.projectRef,
    appliedMigrations: result.appliedMigrations,
    message: result.schemaVersion >= 3
      ? `Firm database upgraded and verified at schema v${result.schemaVersion}. The one-time Management API token was not saved.`
      : `Firm database reports schema v${result.schemaVersion}; voice remains blocked until v3 is installed.`,
  });
}));

apiRouter.delete('/tenants/:tenantId/supabase', asyncRoute(async (req, res) => {
  const id = tenantId(req);
  await requireTenantRole(req, id, ['owner']);
  await disconnectTenantSupabase(id, req, res);
  res.json({ ok: true, message: 'The shared Supabase connection has been disconnected across all devices. The firm database and its records were not deleted.' });
}));

apiRouter.get('/tenants/:tenantId/integrations', asyncRoute(async (req, res) => {
  const id = tenantId(req);
  await requireTenantRole(req, id);
  const company = await getCompany(id);
  const tenantSupabase = await getTenantSupabaseStatus(id);
  const integrations = {
    gemini: configuredStatus(company, 'gemini'),
    cartesia: configuredStatus(company, 'cartesia'),
    calcom: configuredStatus(company, 'calcom'),
    twilio: configuredStatus(company, 'twilio'),
    supabase: { configured: tenantSupabase.configured, updatedAt: tenantSupabase.lastVerifiedAt, note: tenantSupabase.configured ? `Firm project ${tenantSupabase.projectRef} · schema v${tenantSupabase.schemaVersion}` : 'Connect this firm’s own Supabase project.' },
  };
  res.json({ integrations });
}));

const integrationUpdateSchema = z.object({
  provider: z.enum(['gemini', 'cartesia', 'calcom', 'twilio']),
  apiKey: z.string().trim().max(4096).optional(),
  voiceId: z.string().trim().max(256).optional(),
  eventTypeId: z.number().int().positive().nullable().optional(),
  eventTypeSlug: z.string().trim().max(160).optional(),
  username: z.string().trim().max(160).optional(),
  teamSlug: z.string().trim().max(160).optional(),
  accountSid: z.string().trim().max(128).optional(),
  authToken: z.string().trim().max(512).optional(),
  phoneNumber: z.string().trim().max(32).optional(),
}).strict();

apiRouter.put('/tenants/:tenantId/integrations', asyncRoute(async (req, res) => {
  const id = tenantId(req);
  await requireTenantRole(req, id, ['owner', 'manager']);
  const input = parseBody(integrationUpdateSchema, req.body);
  const company = await getCompany(id);
  const existingStatus = configuredStatus(company, input.provider);
  const existingSecret = await getTenantIntegrationSecret(id, input.provider);
  const updatedAt = new Date().toISOString();
  let nextStatus: ProviderIntegrationStatus = { ...existingStatus };
  const config = { ...company.receptionist_config } as Record<string, unknown>;

  if (input.provider === 'gemini') {
    if (!input.apiKey && !existingSecret?.apiKey && !process.env.GEMINI_API_KEY) {
      throw new HttpError(400, 'Enter a Gemini API key.');
    }
    if (input.apiKey) await saveTenantIntegrationSecret(id, 'gemini', { apiKey: input.apiKey });
    nextStatus = { configured: true, apiKeyConfigured: true, updatedAt, note: 'Encrypted in this clinic’s own Supabase project and loaded by the shared Vercel voice runtime.' };
  } else if (input.provider === 'cartesia') {
    if (input.apiKey) await saveTenantIntegrationSecret(id, 'cartesia', { apiKey: input.apiKey });
    if (input.voiceId) {
      const cartesia = nestedRecord(config.cartesia);
      config.cartesia = { ...cartesia, voice_id: input.voiceId };
    }
    if (!input.apiKey && !input.voiceId) throw new HttpError(400, 'Enter a Cartesia API key or voice ID.');
    const voiceId = nestedRecord(config.cartesia).voice_id;
    const apiKeyConfigured = Boolean(input.apiKey || existingSecret?.apiKey || process.env.CARTESIA_API_KEY);
    nextStatus = cartesiaIntegrationStatus({ ...existingStatus, apiKeyConfigured }, {
      apiKeyProvided: Boolean(input.apiKey),
      voiceIdConfigured: typeof voiceId === 'string' && Boolean(voiceId.trim()),
      updatedAt,
    });
  } else if (input.provider === 'calcom') {
    if (input.apiKey) await saveTenantIntegrationSecret(id, 'calcom', { apiKey: input.apiKey });
    const calcom = nestedRecord(config.calcom);
    const hasNewId = typeof input.eventTypeId === 'number' && Number.isInteger(input.eventTypeId) && input.eventTypeId > 0;
    const hasNewSlug = Boolean(input.eventTypeSlug);
    if (hasNewId && hasNewSlug) throw new HttpError(400, 'Use either a numeric Cal.com event type ID or a slug, not both.');
    if (hasNewId) {
      config.calcom = { ...calcom, event_type_id: input.eventTypeId, event_type_slug: null, username: null, team_slug: null };
    } else if (hasNewSlug) {
      const username = input.username || null;
      const teamSlug = input.teamSlug || null;
      if (Boolean(username) === Boolean(teamSlug)) throw new HttpError(400, 'A Cal.com event slug needs exactly one username or team slug.');
      config.calcom = { ...calcom, event_type_id: null, event_type_slug: input.eventTypeSlug, username, team_slug: teamSlug };
    } else if (input.username || input.teamSlug) {
      if (Boolean(input.username) === Boolean(input.teamSlug)) throw new HttpError(400, 'Use either a username or team slug.');
      config.calcom = { ...calcom, username: input.username || null, team_slug: input.teamSlug || null };
    }
    if (!input.apiKey && !hasNewId && !hasNewSlug && !input.username && !input.teamSlug) {
      throw new HttpError(400, 'Enter a Cal.com API key or event selector.');
    }
    const resolved = nestedRecord(config.calcom);
    const apiKeyConfigured = Boolean(input.apiKey || existingSecret?.apiKey || process.env.CALCOM_API_KEY);
    nextStatus = calcomIntegrationStatus({ ...existingStatus, apiKeyConfigured }, {
      apiKeyProvided: Boolean(input.apiKey),
      selectorConfigured: Boolean(resolved.event_type_id || (resolved.event_type_slug && (resolved.username || resolved.team_slug))),
      updatedAt,
    });
  } else {
    const accountSid = input.accountSid?.trim() ?? '';
    const authToken = input.authToken?.trim() ?? '';
    const phoneNumber = input.phoneNumber?.trim() ?? '';
    if (!/^AC[a-zA-Z0-9]{20,64}$/.test(accountSid) || authToken.length < 16 || !/^\+[1-9]\d{7,14}$/.test(phoneNumber)) {
      throw new HttpError(400, 'Enter a Twilio Account SID, Auth Token and E.164 phone number. Values are stored only; phone transport remains disabled.');
    }
    await saveTenantIntegrationSecret(id, 'twilio', { accountSid, authToken, phoneNumber });
    nextStatus = { configured: false, updatedAt, note: 'Credentials are encrypted but phone transport is not implemented or enabled.' };
  }

  if (input.provider === 'cartesia' || input.provider === 'calcom') {
    await updateCompany(id, { receptionist_config: config });
  }
  await updateIntegrationStatus(id, input.provider, nextStatus);
  res.json({
    ok: true,
    provider: input.provider,
    message: input.provider === 'twilio'
      ? 'Credentials were encrypted in this clinic’s own Supabase project. Phone transport remains disabled.'
      : 'Configuration saved securely. The shared Vercel voice runtime uses the updated credentials on the next call.',
  });
}));

const integrationTestRunsInFlight = new Set<string>();

apiRouter.post('/tenants/:tenantId/integration-tests', asyncRoute(async (req, res) => {
  const id = tenantId(req);
  assertTrustedOrigin(req);
  await requireTenantRole(req, id, ['owner', 'manager']);
  const input = parseBody(z.object({
    includeBookingTest: z.boolean().optional().default(false),
  }).strict(), req.body);
  if (integrationTestRunsInFlight.has(id)) {
    throw new HttpError(409, 'An integration test is already running for this firm. Wait for it to finish before starting another.');
  }

  integrationTestRunsInFlight.add(id);
  try {
    const company = await getCompany(id);
    const [gemini, cartesia, calcom, db] = await Promise.all([
      getTenantIntegrationSecret(id, 'gemini'),
      getTenantIntegrationSecret(id, 'cartesia'),
      getTenantIntegrationSecret(id, 'calcom'),
      getTenantSupabase(id),
    ]);
    const config = company.receptionist_config ?? {};
    const cartesiaConfig = nestedRecord(config.cartesia);
    const result = await runTenantIntegrationTests({
      tenantId: id,
      firmName: company.name,
      timeZone: company.timezone || 'America/New_York',
      receptionistConfig: config,
      geminiApiKey: gemini?.apiKey || process.env.GEMINI_API_KEY || '',
      cartesiaApiKey: cartesia?.apiKey || process.env.CARTESIA_API_KEY || '',
      cartesiaVoiceId: typeof cartesiaConfig.voice_id === 'string' ? cartesiaConfig.voice_id.trim() : '',
      calcomApiKey: calcom?.apiKey || process.env.CALCOM_API_KEY || '',
      includeBookingTest: input.includeBookingTest,
    }, { db });
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(result);
  } finally {
    integrationTestRunsInFlight.delete(id);
  }
}));

apiRouter.get('/tenants/:tenantId/deployment-status', asyncRoute(async (req, res) => {
  const id = tenantId(req);
  await requireTenantRole(req, id);
  const company = await getCompany(id);
  const [tenantSupabase, gemini, cartesia] = await Promise.all([
    getTenantSupabaseStatus(id),
    getTenantIntegrationSecret(id, 'gemini'),
    getTenantIntegrationSecret(id, 'cartesia'),
  ]);
  const config = company.receptionist_config ?? {};
  const mode = config.voice_output_mode === 'cartesia' ? 'cartesia' : 'native';
  const cartesiaVoiceId = nestedRecord(config.cartesia).voice_id;
  const geminiReady = Boolean(gemini?.apiKey || process.env.GEMINI_API_KEY);
  const cartesiaReady = mode !== 'cartesia'
    || Boolean((cartesia?.apiKey || process.env.CARTESIA_API_KEY) && typeof cartesiaVoiceId === 'string' && cartesiaVoiceId.trim());
  const databaseReady = Boolean(tenantSupabase.configured && isVoiceDatabaseSchemaReady(tenantSupabase.schemaVersion));
  const runtimeReady = Boolean(databaseReady && geminiReady && cartesiaReady);
  const readinessMessage = !tenantSupabase.configured
    ? 'Connect this firm’s own Supabase project before starting voice.'
    : !databaseReady
      ? `This firm’s Supabase schema is version ${tenantSupabase.schemaVersion ?? 'unknown'}. Upgrade it to v3 in Provider Connections before starting voice so call logs and consultation records can be saved reliably.`
      : !geminiReady
        ? 'Configure the firm’s Gemini API key before starting voice.'
        : !cartesiaReady
          ? 'Configure the firm’s Cartesia API key and voice ID before starting voice.'
          : 'This firm is configured to use the shared Vercel voice runtime.';
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    runtimeAvailable: true,
    runtimeReady,
    status: runtimeReady ? 'ready' : 'configuration_required',
    runtime: 'vercel',
    tenant: company,
    message: readinessMessage,
  });
}));

apiRouter.post('/tenants/:tenantId/voice-token', asyncRoute(async (req, res) => {
  try {
    assertTrustedOrigin(req);
    const id = tenantId(req);
    await requireTenantRole(req, id);
    const company = await getCompany(id);
    if (!company.is_active) throw new HttpError(409, 'This firm is inactive.');
    const receptionist = company.receptionist_config ?? {};
    const voiceOutputMode = receptionist.voice_output_mode === 'cartesia' ? 'cartesia' : 'native';
    const [tenantSupabase, gemini, cartesia] = await Promise.all([
      getTenantSupabaseStatus(id),
      getTenantIntegrationSecret(id, 'gemini'),
      getTenantIntegrationSecret(id, 'cartesia'),
    ]);
    if (!tenantSupabase.configured) {
      throw new HttpError(409, 'Connect this firm’s own Supabase project before starting voice.');
    }
    if (!isVoiceDatabaseSchemaReady(tenantSupabase.schemaVersion)) {
      throw new HttpError(409, `This firm’s Supabase schema is version ${tenantSupabase.schemaVersion ?? 'unknown'}. Upgrade it to v3 in Provider Connections using the one-time Supabase Management API token with database_migrations_read and database_migrations_write permissions. No voice session will start until call logging is compatible.`);
    }
    if (!gemini?.apiKey && !process.env.GEMINI_API_KEY) {
      throw new HttpError(409, 'Configure the Gemini API key before starting the voice assistant.');
    }
    if (voiceOutputMode === 'cartesia' && (!(cartesia?.apiKey || process.env.CARTESIA_API_KEY) || !nestedRecord(receptionist.cartesia).voice_id)) {
      throw new HttpError(409, 'Configure the Cartesia API key and voice ID before using Cartesia output.');
    }
    const tenantConnection = await getTenantSupabaseConnectionCookie(id);
    const token = await new SignJWT({ tenantId: id, purpose: 'voice', voiceOutputMode, tenantConnection })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('3m')
      .sign(new TextEncoder().encode(voiceTokenSigningKeyHex(id)));
    res.setHeader('Cache-Control', 'no-store');
    res.json({ token, expiresInSeconds: 180 });
  } catch (error) {
    // The browser displays the sanitized HttpError, while server logs record
    // the exact failed authorization gate without logging credentials/tokens.
    const status = error instanceof HttpError ? error.status : 500;
    console.warn('[voice-token] authorization rejected', {
      status,
      reason: safeErrorMessage(error),
    });
    throw error;
  }
}));

apiRouter.post('/tenants/:tenantId/voice-diagnostics', asyncRoute(async (req, res) => {
  const id = tenantId(req);
  await requireTenantRole(req, id);
  const input = parseBody(z.object({
    events: z.array(voiceDiagnosticEventSchema).min(1).max(10),
  }).strict(), req.body);
  const saved = await insertVoiceDiagnosticEvents(id, input.events);
  for (const event of input.events) {
    if (event.stage === 'client_runtime_error') {
      console.error('[voice-diagnostics] browser reported runtime error', {
        sessionId: event.sessionId,
        code: event.code ?? 'unknown_voice_error',
        provider: event.provider ?? 'unknown',
        fatal: event.fatal === true,
        processor: event.processor ?? 'unknown',
        textOnly: event.textOnly === true,
        durationMs: event.durationMs ?? null,
        pendingFunctionCalls: event.count ?? 0,
      });
    }
  }
  res.setHeader('Cache-Control', 'no-store');
  res.status(201).json({ ok: true, saved });
}));

apiRouter.get('/tenants/:tenantId/voice-diagnostics', asyncRoute(async (req, res) => {
  const id = tenantId(req);
  await requireTenantRole(req, id);
  const parsedLimit = z.coerce.number().int().min(1).max(200).safeParse(req.query.limit ?? 100);
  const limit = parsedLimit.success ? parsedLimit.data : 100;
  res.setHeader('Cache-Control', 'no-store');
  res.json({ events: await listVoiceDiagnosticEvents(id, limit) });
}));

apiRouter.get('/tenants/:tenantId/usage', asyncRoute(async (req, res) => {
  const id = tenantId(req);
  await requireTenantRole(req, id);
  res.json(await getUsageSummary(id));
}));

apiRouter.get('/tenants/:tenantId/calls', asyncRoute(async (req, res) => {
  const id = tenantId(req);
  await requireTenantRole(req, id);
  res.json({ calls: await listRecentCalls(id) });
}));
