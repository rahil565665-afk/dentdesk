import { Router, type Request } from 'express';
import { decodeJwt, jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';
import { asyncRoute, HttpError, parseBody } from '../http.js';
import { requirePlatformAdmin, requireTenantRole, requireUser } from '../auth/authorization.js';
import { assertTrustedOrigin, login, logout } from '../auth/passcode.js';
import {
  createCompany,
  createCallLog,
  getCompany,
  getCompanyBySlug,
  getUsageSummary,
  listCompanies,
  listRecentCalls,
  recordAppointment,
  recordReschedule,
  updateAgentCallLog,
  updateAppointmentStatus,
  updateCompany,
  updateDeployment,
  updateIntegrationStatus,
  type ManagedCompany,
} from '../integrations/supabase.js';
import {
  assertRenderReady,
  createRenderAgentService,
  deleteRenderService,
  getLatestRenderDeploy,
  getRenderService,
  setRenderEnvironmentVariable,
  triggerRenderDeploy,
} from '../integrations/render.js';
import { assertServerConfig, voiceTokenSigningKeyHex } from '../config.js';
import { connectTenantSupabase, disconnectTenantSupabase, getTenantSupabaseStatus } from '../integrations/tenant-supabase.js';
import { checkPlatformDatabase } from '../integrations/platform-supabase.js';
import { calcomIntegrationStatus, cartesiaIntegrationStatus, type ProviderIntegrationStatus } from '../integrations/provider-status.js';

export const apiRouter = Router();

function tenantId(req: Request): string {
  const value = req.params.tenantId;
  return Array.isArray(value) ? value[0] ?? '' : String(value ?? '');
}

function dashboardOrigin(): string {
  const origin = (process.env.APP_PUBLIC_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : process.env.RENDER_EXTERNAL_URL) || '').trim().replace(/\/$/, '');
  try {
    const url = new URL(origin);
    if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('origin');
    return url.origin;
  } catch {
    throw new HttpError(503, 'Set the dashboard HTTPS origin before deploying a firm intake assistant.');
  }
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

const agentAppointmentSchema = z.object({
  bookingUid: z.string().trim().regex(/^[A-Za-z0-9_-]{6,128}$/),
  status: z.enum(['accepted', 'pending', 'awaiting_host', 'cancelled', 'rescheduled', 'rejected', 'unknown']),
  startsAt: z.string().datetime({ offset: true }),
  endsAt: z.string().datetime({ offset: true }).nullable().optional(),
  appointmentType: z.string().trim().min(1).max(160),
  attendeeName: z.string().trim().min(1).max(160),
  attendeeEmail: z.string().trim().email().max(254).optional(),
  callId: z.string().uuid().nullable().optional(),
}).strict();

apiRouter.get('/agent/clinic-config', asyncRoute(async (req, res) => {
  const id = await assertAgentBridge(req);
  const company = await getCompany(id);
  if (!company.is_active) throw new HttpError(403, "This firm's intake assistant is inactive.");
  res.setHeader('Cache-Control', 'no-store');
  res.json({ id: company.id, name: company.name, firm_name: company.name, business_type: company.business_type, timezone: company.timezone, receptionist_config: { ...company.receptionist_config, firm_name: company.name, clinic_name: company.name } });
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
    status: z.enum(['accepted', 'pending', 'awaiting_host', 'unknown']),
    startsAt: z.string().datetime({ offset: true }),
    endsAt: z.string().datetime({ offset: true }),
    callId: z.string().uuid().nullable().optional(),
  }).strict(), req.body);
  await recordReschedule(id, input.oldBookingUid, input.newBookingUid ?? undefined, input.status, input.startsAt, input.endsAt, input.callId ?? undefined);
  res.json({ ok: true });
}));

apiRouter.get('/health', asyncRoute(async (_req, res) => {
  assertServerConfig();
  await checkPlatformDatabase();
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, service: 'counseldesk-dashboard', configurationReady: true, platformDatabaseReady: true });
}));

apiRouter.get('/session', asyncRoute(async (req, res) => {
  if (!req.user) return res.json({ authenticated: false, user: null });
  const user = await requireUser(req);
  res.json({ authenticated: true, user: { id: user.id, email: user.email, name: user.display_name, isPlatformAdmin: user.is_platform_admin } });
}));

apiRouter.post('/auth/login', asyncRoute(async (req, res) => { await login(req, res); }));
apiRouter.post('/auth/logout', asyncRoute(async (req, res) => { logout(req, res); }));

apiRouter.get('/tenants', asyncRoute(async (req, res) => {
  const user = await requirePlatformAdmin(req);
  res.json({ tenants: await listCompanies(user) });
}));

const createTenantSchema = z.object({
  name: z.string().trim().min(1).max(160),
  slug: z.string().trim().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80),
  timezone: z.string().trim().min(1).max(64).refine((value) => { try { new Intl.DateTimeFormat('en-US', { timeZone: value }); return true; } catch { return false; } }, 'Use a valid IANA time zone.'),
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
    supabaseSecretKey: z.string().min(1).max(4096),
  }).strict(),
}).strict();

apiRouter.post('/tenants', asyncRoute(async (req, res) => {
  await requirePlatformAdmin(req);
  const input = parseBody(createTenantSchema, req.body);
  const integration = input.integrations;
  const geminiApiKey = integration.geminiApiKey || process.env.GEMINI_API_KEY?.trim() || '';
  const cartesiaApiKey = integration.cartesiaApiKey || process.env.CARTESIA_API_KEY?.trim() || '';
  const cartesiaVoiceId = integration.cartesiaVoiceId || process.env.CARTESIA_VOICE_ID?.trim() || '';
  const calcomApiKey = integration.calcomApiKey || process.env.CALCOM_API_KEY?.trim() || '';
  const voiceOutputMode = input.receptionist_config.voice_output_mode ?? 'cartesia';
  const supabaseUrl = integration.supabaseUrl;
  const supabaseSecretKey = integration.supabaseSecretKey;
  if (!geminiApiKey) {
    throw new HttpError(400, 'A Gemini API key is required for conversation reasoning. Enter it for this firm or configure GEMINI_API_KEY as a protected dashboard-server default.');
  }
  if (voiceOutputMode === 'cartesia' && (!cartesiaApiKey || !cartesiaVoiceId)) {
    throw new HttpError(400, 'Cartesia mode requires both a Cartesia API key and a Cartesia voice ID. Enter both for this firm or configure protected CARTESIA_API_KEY and CARTESIA_VOICE_ID server defaults.');
  }
  const hasEventId = integration.calcomEventTypeId !== null;
  const hasEventSlug = Boolean(integration.calcomEventTypeSlug);
  if ((hasEventId && hasEventSlug) || (hasEventSlug && Boolean(integration.calcomUsername) === Boolean(integration.calcomTeamSlug))) {
    throw new HttpError(400, 'Use a numeric Cal.com event type ID, or a slug with exactly one username or team slug.');
  }
  await assertRenderReady();
  const origin = dashboardOrigin();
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
  const existing = await getCompanyBySlug(input.slug);
  if (existing?.render_service_id) {
    throw new HttpError(409, 'A receptionist already exists for this firm slug. Open the existing firm workspace instead of creating a duplicate.');
  }
  const company = existing
    ? await updateCompany(existing.id, {
        name: input.name,
        business_type: 'law_firm',
        timezone: input.timezone,
        is_active: true,
        receptionist_config: receptionistConfig,
        render_deployment_status: 'creating',
      })
    : await createCompany({
        slug: input.slug,
        name: input.name,
        businessType: 'law_firm',
        timezone: input.timezone,
        receptionistConfig,
      });
  const updatedAt = new Date().toISOString();
  const integrationStatus = {
    gemini: { configured: true, updatedAt, note: 'Gemini conversation and reasoning key is present in the Render service environment' },
    cartesia: { configured: Boolean(cartesiaApiKey && cartesiaVoiceId), apiKeyConfigured: Boolean(cartesiaApiKey), voiceIdConfigured: Boolean(cartesiaVoiceId), updatedAt, note: cartesiaApiKey && cartesiaVoiceId ? 'Cartesia Ink speech recognition and Sonic speech output are configured' : 'Not configured; select Gemini speech mode or add a Cartesia key and voice ID' },
    calcom: { configured: Boolean(calcomApiKey) && (hasEventId || (hasEventSlug && Boolean(integration.calcomUsername || integration.calcomTeamSlug))), apiKeyConfigured: Boolean(calcomApiKey), selectorConfigured: hasEventId || (hasEventSlug && Boolean(integration.calcomUsername || integration.calcomTeamSlug)), updatedAt, note: calcomApiKey && (hasEventId || hasEventSlug) ? 'Render environment variable and event selector present' : 'Optional; configure an API key and event selector to enable scheduling' },
    supabase: { configured: false, updatedAt, note: 'Verifying firm-owned Supabase project' },
    twilio: { configured: false, note: 'Not connected' },
  };
  let createdServiceId: string | null = null;
  try {
    await updateDeployment(company.id, { render_deployment_status: 'creating' });
    await connectTenantSupabase(company.id, supabaseUrl, supabaseSecretKey);
    integrationStatus.supabase = { configured: true, updatedAt, note: 'Firm-owned Supabase project verified and encrypted in the platform Supabase database' };
    const created = await createRenderAgentService({
      tenantSlug: input.slug,
      tenantId: company.id,
      envVars: {
        TENANT_ID: company.id,
        GEMINI_API_KEY: geminiApiKey,
        CARTESIA_API_KEY: cartesiaApiKey,
        CALCOM_API_KEY: calcomApiKey,
        VOICE_TOKEN_SIGNING_SECRET: voiceTokenSigningKeyHex(company.id),
        DASHBOARD_ORIGIN: origin,
        TWILIO_ENABLED: 'false',
      },
    });
    createdServiceId = created.service.id;
    const tenant = await updateCompany(company.id, {
      render_service_id: created.service.id,
      render_service_url: created.service.url,
      render_deployment_status: created.deployId ? 'building' : 'creating',
      render_last_deploy_id: created.deployId,
      render_last_deploy_at: created.deployId ? updatedAt : null,
      integration_status: integrationStatus,
    });
    res.status(201).json({ tenant });
  } catch (error) {
    if (createdServiceId) await deleteRenderService(createdServiceId).catch(() => {});
    await updateDeployment(company.id, { render_deployment_status: 'failed' }).catch(() => {});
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
    timezone: z.string().trim().min(1).max(64).refine((value) => { try { new Intl.DateTimeFormat('en-US', { timeZone: value }); return true; } catch { return false; } }, 'Use a valid IANA time zone.').optional(),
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
    secretKey: z.string().min(1).max(4096),
  }).strict(), req.body);
  const status = await connectTenantSupabase(id, input.url, input.secretKey);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, supabase: status, message: 'Supabase project verified and connected. The secret key is encrypted and will not be shown again.' });
}));

apiRouter.delete('/tenants/:tenantId/supabase', asyncRoute(async (req, res) => {
  const id = tenantId(req);
  await requireTenantRole(req, id, ['owner']);
  await disconnectTenantSupabase(id);
  res.json({ ok: true, message: 'Firm Supabase connection disconnected.' });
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
  if (!company.render_service_id) throw new HttpError(409, "Deploy this firm's intake assistant before updating its integrations.");
  const existingStatus = configuredStatus(company, input.provider);
  const updatedAt = new Date().toISOString();
  let secretChanged = false;
  let nextStatus: ProviderIntegrationStatus = { ...existingStatus };
  const config = { ...company.receptionist_config } as Record<string, unknown>;

  if (input.provider === 'gemini') {
    if (!input.apiKey) throw new HttpError(400, 'Enter a Gemini API key.');
    await setRenderEnvironmentVariable(company.render_service_id, 'GEMINI_API_KEY', input.apiKey);
    secretChanged = true;
    nextStatus = { configured: true, updatedAt, note: 'Configured in the Render service environment' };
  } else if (input.provider === 'cartesia') {
    if (input.apiKey) {
      await setRenderEnvironmentVariable(company.render_service_id, 'CARTESIA_API_KEY', input.apiKey);
      secretChanged = true;
    }
    if (input.voiceId) {
      const cartesia = nestedRecord(config.cartesia);
      config.cartesia = { ...cartesia, voice_id: input.voiceId };
    }
    if (!input.apiKey && !input.voiceId) throw new HttpError(400, 'Enter a Cartesia API key or voice ID.');
    const voiceId = nestedRecord(config.cartesia).voice_id;
    nextStatus = cartesiaIntegrationStatus(existingStatus, {
      apiKeyProvided: Boolean(input.apiKey),
      voiceIdConfigured: typeof voiceId === 'string' && Boolean(voiceId.trim()),
      updatedAt,
    });
  } else if (input.provider === 'calcom') {
    if (input.apiKey) {
      await setRenderEnvironmentVariable(company.render_service_id, 'CALCOM_API_KEY', input.apiKey);
      secretChanged = true;
    }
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
    if (!input.apiKey && !hasNewId && !hasNewSlug && !input.username && !input.teamSlug) throw new HttpError(400, 'Enter a Cal.com API key or event selector.');
    const resolved = nestedRecord(config.calcom);
    nextStatus = calcomIntegrationStatus(existingStatus, {
      apiKeyProvided: Boolean(input.apiKey),
      selectorConfigured: Boolean(resolved.event_type_id || (resolved.event_type_slug && (resolved.username || resolved.team_slug))),
      updatedAt,
    });
  } else {
    const accountSid = input.accountSid?.trim() ?? '';
    const authToken = input.authToken?.trim() ?? '';
    const phoneNumber = input.phoneNumber?.trim() ?? '';
    if (!/^AC[a-zA-Z0-9]{20,64}$/.test(accountSid) || authToken.length < 16 || !/^\+[1-9]\d{7,14}$/.test(phoneNumber)) {
      throw new HttpError(400, 'Enter a Twilio Account SID, Auth Token and E.164 phone number. Values are stored only; Twilio remains disconnected.');
    }
    await Promise.all([
      setRenderEnvironmentVariable(company.render_service_id, 'TWILIO_ACCOUNT_SID', accountSid),
      setRenderEnvironmentVariable(company.render_service_id, 'TWILIO_AUTH_TOKEN', authToken),
      setRenderEnvironmentVariable(company.render_service_id, 'TWILIO_PHONE_NUMBER', phoneNumber),
      setRenderEnvironmentVariable(company.render_service_id, 'TWILIO_ENABLED', 'false'),
    ]);
    secretChanged = true;
    nextStatus = { configured: true, updatedAt, note: 'Credentials stored only; phone transport remains disabled and no Twilio API calls are made' };
  }

  if (input.provider === 'cartesia' || input.provider === 'calcom') await updateCompany(id, { receptionist_config: config });
  if (secretChanged) {
    const deployment = await triggerRenderDeploy(company.render_service_id);
    await updateDeployment(id, {
      render_deployment_status: 'building',
      render_last_deploy_id: deployment.deployId,
      render_last_deploy_at: updatedAt,
    });
  }
  await updateIntegrationStatus(id, input.provider, nextStatus);
  res.json({ ok: true, provider: input.provider, message: input.provider === 'twilio'
    ? 'Credentials saved to the Render service. Twilio remains disabled; no Twilio API or phone configuration was used.'
    : 'Configuration saved server-side. Secret values are not returned.' });
}));

apiRouter.get('/tenants/:tenantId/deployment-status', asyncRoute(async (req, res) => {
  const id = tenantId(req);
  await requireTenantRole(req, id);
  const company = await getCompany(id);
  if (!company.render_service_id) {
    return res.json({ serviceConfigured: false, published: false, runtimeReady: null, status: company.render_deployment_status ?? 'Not deployed', message: 'No Render service is registered.' });
  }
  const [service, deploy] = await Promise.all([
    getRenderService(company.render_service_id),
    getLatestRenderDeploy(company.render_service_id),
  ]);
  const status = deploy?.status ?? company.render_deployment_status ?? 'unknown';
  await updateDeployment(id, {
    render_service_url: service.url,
    render_deployment_status: status === 'live' ? 'live' : status === 'build_failed' || status === 'update_failed' ? 'failed' : service.suspended === 'suspended' ? 'suspended' : 'building',
    render_last_deploy_id: deploy?.id ?? company.render_last_deploy_id ?? null,
    render_last_deploy_at: deploy?.updatedAt ?? deploy?.createdAt ?? company.render_last_deploy_at ?? null,
  });
  const updatedCompany = await getCompany(id);
  res.json({
    serviceConfigured: true,
    published: Boolean(service.url),
    runtimeReady: null,
    status: service.suspended === 'suspended' ? 'Suspended / waking on request' : status,
    serviceUrl: service.url,
    deployId: deploy?.id ?? null,
    tenant: updatedCompany,
    message: 'Runtime health is probed only after the user starts a voice test so dashboard refresh does not wake a sleeping Free service.',
  });
}));

apiRouter.post('/tenants/:tenantId/redeploy', asyncRoute(async (req, res) => {
  const id = tenantId(req);
  await requirePlatformAdmin(req);
  const company = await getCompany(id);
  if (!company.render_service_id) throw new HttpError(409, 'This firm has no intake assistant to redeploy.');
  const result = await triggerRenderDeploy(company.render_service_id);
  await updateDeployment(id, {
    render_deployment_status: 'building',
    render_last_deploy_id: result.deployId,
    render_last_deploy_at: new Date().toISOString(),
  });
  res.json({ ok: true, deployId: result.deployId, message: 'Render redeployment was requested.' });
}));

apiRouter.delete('/tenants/:tenantId/agent', asyncRoute(async (req, res) => {
  const id = tenantId(req);
  await requirePlatformAdmin(req);
  const company = await getCompany(id);
  if (!company.render_service_id) throw new HttpError(409, 'This firm has no intake assistant service to remove.');
  await deleteRenderService(company.render_service_id);
  await updateDeployment(id, {
    render_service_id: null,
    render_service_url: null,
    render_deployment_status: 'not_created',
    render_last_deploy_id: null,
    render_last_deploy_at: null,
  });
  const updatedAt = new Date().toISOString();
  for (const provider of ['gemini', 'cartesia', 'calcom', 'twilio'] as const) {
    await updateIntegrationStatus(id, provider, {
      configured: false,
      updatedAt,
      note: 'Render agent removed; configure again when creating another service',
    });
  }
  const updatedCompany = await getCompany(id);
  res.json({ ok: true, tenant: updatedCompany, message: "Render service deleted; the firm's call and consultation history was preserved." });
}));

apiRouter.post('/tenants/:tenantId/voice-token', asyncRoute(async (req, res) => {
  assertTrustedOrigin(req);
  const id = tenantId(req);
  await requireTenantRole(req, id);
  const company = await getCompany(id);
  if (!company.is_active) throw new HttpError(409, 'This firm is inactive.');
  if (!company.render_service_url) throw new HttpError(409, 'This firm has no deployed intake assistant.');
  const receptionist = company.receptionist_config ?? {};
  const voiceOutputMode = receptionist.voice_output_mode === 'cartesia' ? 'cartesia' : 'native';
  if (voiceOutputMode === 'cartesia' && !configuredStatus(company, 'cartesia').configured) {
    throw new HttpError(409, 'Configure the Cartesia API key and voice ID before using Cartesia output.');
  }
  const token = await new SignJWT({ tenantId: id, purpose: 'voice', voiceOutputMode })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('3m')
    .sign(new TextEncoder().encode(voiceTokenSigningKeyHex(id)));
  res.setHeader('Cache-Control', 'no-store');
  res.json({ token, expiresInSeconds: 180 });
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
