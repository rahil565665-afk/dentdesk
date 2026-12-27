import { useEffect, useMemo, useState } from 'react';
import { Activity, CalendarDays, ChevronDown, ChevronRight, CircleHelp, Headphones, LayoutDashboard, LogOut, Mic2, Plus, Settings2, ShieldCheck, SlidersHorizontal, Scale, X } from 'lucide-react';
import { api, type IntegrationTestRun } from './api.js';
import * as React from 'react';
import type { Company, IntegrationStatus, SessionUser } from './types.js';

const VoiceTester = React.lazy(() => import('./VoiceTester.js').then((module) => ({ default: module.VoiceTester })));

type Page = 'overview' | 'voice' | 'firm' | 'integrations' | 'calls';
type DeploymentSnapshot = { configured: boolean | null; runtimeReady: boolean | null; status: string; message: string; error: string };
type UsageSummary = { calls: number; appointments: number; escalationCount: number; talkSeconds: number; periodStart: string };

const shortName = (name: string) => name.split(' ').slice(0, 2).map((word) => word[0]).join('').toUpperCase();

export function App() {
  const [user, setUser] = useState<SessionUser | null>(null);
  const [tenants, setTenants] = useState<Company[]>([]);
  const [activeId, setActiveId] = useState('');
  const [tenantsLoading, setTenantsLoading] = useState(false);
  const [tenantsLoadFailed, setTenantsLoadFailed] = useState(false);
  const tenantRequestRef = React.useRef(0);
  const [page, setPage] = useState<Page>('overview');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [showConnectExisting, setShowConnectExisting] = useState(false);
  const [navOpen, setNavOpen] = useState(true);
  const [passcode, setPasscode] = useState('');
  const [authenticating, setAuthenticating] = useState(false);
  const [authStatus, setAuthStatus] = useState('');
  const active = useMemo(() => tenants.find((tenant) => tenant.id === activeId) ?? tenants[0] ?? null, [activeId, tenants]);

  async function load(showLoading = true, clearMessages = true): Promise<boolean> {
    if (showLoading) setLoading(true);
    if (clearMessages) {
      setError('');
      setAuthStatus('');
    }
    try {
      const session = await api.getSession();
      setUser(session.user);
      if (session.user) {
        const requestId = ++tenantRequestRef.current;
        setTenants([]);
        setActiveId('');
        setTenantsLoading(true);
        setTenantsLoadFailed(false);
        void api.tenants()
          .then((data) => {
            if (requestId !== tenantRequestRef.current) return;
            setTenants(data);
            const selected = data.find((tenant) => tenant.id === activeId) ?? data[0];
            setActiveId((current) => data.some((tenant) => tenant.id === current) ? current : data[0]?.id ?? '');
            if (selected?.connectionStatus === 'disconnected') {
              setPage('integrations');
              setError('Reconnect this firm’s Supabase project. Its shared directory entry is preserved across devices.');
            }
          })
          .catch((cause) => {
            if (requestId !== tenantRequestRef.current) return;
            setTenants([]);
            setActiveId('');
            setTenantsLoadFailed(true);
            setError(cause instanceof Error ? `Signed in, but law firm workspaces could not be loaded: ${cause.message}` : 'Signed in, but law firm workspaces could not be loaded.');
          })
          .finally(() => {
            if (requestId === tenantRequestRef.current) setTenantsLoading(false);
          });
        return true;
      }
      tenantRequestRef.current += 1;
      setTenants([]);
      setActiveId('');
      setTenantsLoading(false);
      setTenantsLoadFailed(false);
      return false;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load the console.');
      return false;
    } finally {
      if (showLoading) setLoading(false);
    }
  }

  useEffect(() => { void load(); }, []);

  async function signIn(event: React.FormEvent) {
    event.preventDefault();
    if (authenticating || !passcode) return;
    setAuthenticating(true);
    setError('');
    setAuthStatus('Checking your passcode securely…');
    try {
      await api.login(passcode);
      setAuthStatus('Passcode accepted. Opening your workspace…');
      const authenticated = await load(false, false);
      if (!authenticated) {
        setError((current) => current || 'The passcode was accepted, but your login session could not be confirmed. Your passcode has been kept; please try again.');
        setAuthStatus('');
        return;
      }
      setPasscode('');
      setAuthStatus('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Sign-in failed. Please try again.');
      setAuthStatus('');
    } finally {
      setAuthenticating(false);
    }
  }

  async function signOut() {
    try {
      await api.logout();
      tenantRequestRef.current += 1;
      setUser(null);
      setTenants([]);
      setActiveId('');
      setTenantsLoading(false);
      setTenantsLoadFailed(false);
      setPasscode('');
      setAuthStatus('');
    } catch (cause) {
      setError(cause instanceof Error ? `Could not sign out: ${cause.message}` : 'Could not sign out. Please try again.');
    }
  }

  async function createTenant(input: {
    name: string; slug: string; timezone: string;
    receptionist_config: { firm_name: string; practice_areas: string[]; jurisdictions: string[]; greeting: string; knowledge_base: string; voice_output_mode: 'native' | 'cartesia'; working_hours: Record<string, { enabled: boolean; start: string; end: string }> };
    integrations: { geminiApiKey: string; cartesiaApiKey: string; cartesiaVoiceId: string; calcomApiKey: string; calcomEventTypeId: number | null; calcomEventTypeSlug: string; calcomUsername: string; calcomTeamSlug: string; supabaseUrl: string; supabaseSecretKey: string; supabaseManagementToken: string };
  }) {
    const created = await api.createTenant(input);
    setTenants((current) => [created, ...current]);
    setActiveId(created.id);
    return created;
  }

  async function connectExistingClinic(url: string, secretKey: string, managementToken: string): Promise<Company> {
    const connected = await api.connectExistingSupabase(url, secretKey, managementToken);
    setTenants((current) => [connected, ...current.filter((tenant) => tenant.id !== connected.id)]);
    setActiveId(connected.id);
    setPage('overview');
    setError('');
    return connected;
  }

  const pageTitle: Record<Page, string> = { overview: 'Firm overview', voice: 'Voice test lab', firm: 'Firm intake setup', integrations: 'Provider connections', calls: 'Call activity' };

  if (loading) return <div className="loading-screen"><div className="spinner" /><span>Loading reception console</span></div>;

  if (!user) return <main className="login-wrap"><div className="login-card"><div className="brand-symbol"><Scale size={25} /></div><div className="eyebrow">COUNSELDESK · LEGAL INTAKE OPERATIONS</div><h1>A thoughtful first response,<br /><em>for every new matter.</em></h1><p>Enter your workspace passcode to configure your firm's intake assistant, test its call experience, and review enquiry activity.</p>{error && <div className="alert error">{error}</div>}<form onSubmit={(event) => void signIn(event)} aria-busy={authenticating}><label className="form-field"><span>Workspace passcode</span><input type="password" autoComplete="current-password" value={passcode} onChange={(event) => setPasscode(event.target.value)} disabled={authenticating} required /></label><button type="submit" className="button primary wide" disabled={authenticating || !passcode}>{authenticating && <span className="button-spinner" aria-hidden="true" />}{authenticating ? 'Signing in…' : 'Continue'}{!authenticating && <ChevronRight size={17} />}</button></form>{authStatus && <div className="login-progress" role="status" aria-live="polite">{authStatus}</div>}<div className="login-note"><ShieldCheck size={15} /> Secure passcode sign-in · Clinic connections are independent</div></div><div className="login-aside"><span className="mini-label">LEGAL INTAKE CONSOLE</span><div className="signal-wave"><i /><i /><i /><i /><i /><i /><i /><i /><i /><i /><i /><i /><i /><i /><i /><i /><i /><i /><i /></div><div className="aside-title">Every matter starts<br />with listening.</div><div className="aside-copy">New enquiries, consultation scheduling, and a smooth handoff to your legal team.</div></div></main>;

  if (!active && !user.isPlatformAdmin) return <main className="login-wrap"><div className="login-card"><div className="brand-symbol"><Scale size={25} /></div><div className="eyebrow">ACCOUNT READY</div><h1>Firm access<br /><em>is not assigned.</em></h1><p>Your account is signed in, but no law firm has been assigned. Ask the dashboard administrator to connect the firm’s own Supabase project.</p><button className="button secondary" onClick={() => void signOut()}><LogOut size={16} /> Sign out</button></div></main>;

  const navigation: Array<{ id: Page; label: string; icon: typeof LayoutDashboard }> = [
    { id: 'overview', label: 'Overview', icon: LayoutDashboard },
    { id: 'voice', label: 'Voice test', icon: Headphones },
    { id: 'firm', label: 'Firm setup', icon: Settings2 },
    { id: 'integrations', label: 'Provider connections', icon: SlidersHorizontal },
    { id: 'calls', label: 'Call activity', icon: Activity },
  ];
  const voiceTenant = active ? {
    ...active,
    agentUrl: `${window.location.origin}/api/voice?tenant_id=${encodeURIComponent(active.id)}`,
  } as Company : null;

  return <div className="app-shell">
    <aside className={`sidebar ${navOpen ? '' : 'sidebar-collapsed'}`}>
      <div className="sidebar-brand"><div className="brand-symbol small"><Scale size={18} /></div>{navOpen && <div><strong>counseldesk</strong><span>LEGAL INTAKE CONSOLE</span></div>}<button className="icon-button nav-toggle" aria-label="Collapse navigation" onClick={() => setNavOpen(!navOpen)}><ChevronDown size={16} /></button></div>
      {navOpen && <div className="sidebar-section-label">WORKSPACE</div>}
      <div className="nav-list">{navigation.map((item) => <button key={item.id} className={`nav-item ${page === item.id ? 'active' : ''}`} onClick={() => setPage(item.id)} title={item.label}><item.icon size={17} />{navOpen && <span>{item.label}</span>}{navOpen && item.id === 'voice' && <span className="nav-live">TEST</span>}</button>)}</div>
      <div className="sidebar-bottom">{navOpen && <div className="security-card"><div className="security-top"><span className="status-dot mint" />PRIVATE FIRM WORKSPACE</div><p>Firm settings and integration credentials are accessible only to authorized users.</p></div>}<button className="user-row" onClick={() => void signOut()}><div className="avatar">{shortName(user.name || user.email)}</div>{navOpen && <div className="user-meta"><strong>{user.name || user.email}</strong><span>{user.isPlatformAdmin ? 'Dashboard administrator' : 'Workspace user'}</span></div>}<LogOut size={15} className="logout-icon" /></button></div>
    </aside>
    <main className="main-panel">
      <header className="topbar"><div className="breadcrumbs"><span>Workspace</span><ChevronRight size={14} /><strong>{pageTitle[page]}</strong></div><div className="topbar-right"><span className="topbar-status"><i className="status-dot mint" /> CONSOLE READY</span><button className="help-button" title="Help"><CircleHelp size={16} /></button></div></header>
      <div className="content-scroll">{authStatus && <div className="login-progress dashboard-progress" role="status" aria-live="polite">{authStatus}</div>}
        <div className="page-heading"><div><div className="eyebrow">{page === 'voice' ? 'BROWSER AUDIO · NO PHONE LINE' : 'MULTI-TENANT RECEPTION'}</div><h1>{pageTitle[page]}</h1><p>{page === 'overview' ? 'A clear view of your law firm, intake assistant, and consultation readiness.' : page === 'voice' ? 'Test the receptionist with your microphone before connecting a phone line.' : page === 'firm' ? 'Configure your intake greeting, practice areas, jurisdictions, conflict-screening workflow, and consultation hours.' : page === 'integrations' ? 'Upgrade this firm’s database and replace provider credentials at any time, even after the receptionist has been created.' : 'Recent calls, handoff requests, and assistant activity.'}</p></div><div className="heading-actions">{active && page !== 'integrations' && <button className="button secondary" onClick={() => setPage('integrations')}><SlidersHorizontal size={16} /> Provider connections</button>}{user.isPlatformAdmin && <><button className="button secondary" onClick={() => setShowConnectExisting(true)}>Connect existing clinic</button><button className="button primary" onClick={() => setShowCreate(true)}><Plus size={16} /> Add law firm</button></>}</div></div>
        {error && <div className="alert error inline-alert">{error}<button onClick={() => setError('')}><X size={14} /></button></div>}
        {active && <div className="tenant-context"><div className="tenant-monogram">{shortName(active.name)}</div><div className="tenant-context-name"><span>ACTIVE FIRM</span><strong>{active.name}</strong></div><div className="tenant-switcher"><select aria-label="Choose active law firm" value={active.id} onChange={(event) => { const selected = tenants.find((tenant) => tenant.id === event.target.value); setActiveId(event.target.value); if (selected?.connectionStatus === 'disconnected') { setPage('integrations'); setError('Reconnect this firm by verifying its own Supabase project URL and secret key.'); } else setError(''); }}>{tenants.map((tenant) => <option key={tenant.id} value={tenant.id}>{tenant.name}{tenant.connectionStatus === 'disconnected' ? ' · reconnect' : ''}</option>)}</select><ChevronDown size={14} /></div><span className={`pill ${active.connectionStatus === 'disconnected' || !active.is_active ? 'paused-pill' : 'active-pill'}`}><i />{active.connectionStatus === 'disconnected' ? 'RECONNECT' : active.is_active ? 'ACTIVE' : 'PAUSED'}</span></div>}
        {!active && user.isPlatformAdmin && tenantsLoading && <div className="workspace-loading"><span className="spinner" /><span>Loading law firm workspaces…</span></div>}
        {!active && user.isPlatformAdmin && !tenantsLoading && tenantsLoadFailed && <div className="empty-state"><div className="empty-icon"><Activity size={22} /></div><h2>Could not load law firm workspaces</h2><p>Your session is active, but the firm list could not be retrieved. Check your connection and retry.</p><button className="button secondary" onClick={() => void load(false, true)}>Retry loading firms</button></div>}
        {!active && user.isPlatformAdmin && !tenantsLoading && !tenantsLoadFailed && <div className="empty-state"><div className="empty-icon"><Scale size={22} /></div><h2>Create your first firm intake assistant</h2><p>Each firm's assistant runs inside the same Vercel deployment. Creating a firm adds configuration, not another deployment.</p><div className="modal-actions"><button className="button primary" onClick={() => setShowConnectExisting(true)}>Connect existing clinic</button><button className="button secondary" onClick={() => setShowCreate(true)}><Plus size={16} /> Add new clinic</button></div></div>}
        {active && page === 'overview' && <Overview key={active.id} tenant={active} go={setPage} />}
        {active && page === 'voice' && voiceTenant && <React.Suspense fallback={<div className="loading-screen"><div className="spinner" /><span>Loading voice test tools</span></div>}><VoiceTester key={active.id} tenant={voiceTenant} /></React.Suspense>}
        {active && page === 'firm' && <FirmSetup key={active.id} tenant={active} onUpdate={(next) => setTenants((items) => items.map((item) => item.id === next.id ? next : item))} />}
        {active && page === 'integrations' && <Integrations key={active.id} tenant={active} />}
        {active && page === 'calls' && <CallActivity key={active.id} tenant={active} />}
      </div>
    </main>
    {showConnectExisting && <ConnectExistingClinicModal
      onClose={() => setShowConnectExisting(false)}
      onConnect={connectExistingClinic}
      onOpenWorkspace={() => setShowConnectExisting(false)}
    />}
    {showCreate && <CreateFirmModal
      onClose={() => setShowCreate(false)}
      onCreate={createTenant}
      onOpenFirm={() => { setShowCreate(false); setPage('firm'); }}
    />}
  </div>;
}

function Overview({ tenant, go }: { tenant: Company; go: (page: Page) => void }) {
  const [integrations, setIntegrations] = useState<Record<string, IntegrationStatus>>({});
  const [calls, setCalls] = useState<any[]>([]);
  const [callsLoading, setCallsLoading] = useState(true);
  const [activityError, setActivityError] = useState('');
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [usageLoading, setUsageLoading] = useState(true);
  const [usageError, setUsageError] = useState('');
  const [deployment, setDeployment] = useState<DeploymentSnapshot>({ configured: true, runtimeReady: null, status: 'Shared Vercel runtime', message: '', error: '' });
  const [refreshing, setRefreshing] = useState(false);
  async function refreshDeployment() {
    setRefreshing(true);
    try {
      const data = await api.deploymentStatus(tenant.id);
      setDeployment({
        configured: data.runtimeAvailable === true,
        runtimeReady: typeof data.runtimeReady === 'boolean' ? data.runtimeReady : null,
        status: typeof data.status === 'string' ? data.status : 'Shared Vercel runtime',
        message: typeof data.message === 'string' ? data.message : '',
        error: typeof data.error === 'string' ? data.error : typeof data.message === 'string' && data.ok === false ? data.message : '',
      });
    } catch (cause) {
      setDeployment((current) => ({ ...current, error: cause instanceof Error ? cause.message : 'Could not refresh runtime status.' }));
    } finally { setRefreshing(false); }
  }
  useEffect(() => {
    let current = true;
    setIntegrations({});
    setCalls([]);
    setCallsLoading(true);
    setActivityError('');
    void Promise.allSettled([api.integrations(tenant.id), api.calls(tenant.id)]).then(([integrationResult, callResult]) => {
      if (!current) return;
      const errors: string[] = [];
      if (integrationResult.status === 'fulfilled') setIntegrations(integrationResult.value);
      else errors.push(integrationResult.reason instanceof Error ? integrationResult.reason.message : 'Could not load provider settings.');
      if (callResult.status === 'fulfilled') setCalls(callResult.value);
      else errors.push(callResult.reason instanceof Error ? callResult.reason.message : 'Could not load recent calls.');
      setActivityError(errors.join(' '));
      setCallsLoading(false);
    });
    void refreshDeployment();
    setUsage(null);
    setUsageLoading(true);
    setUsageError('');
    void api.usage(tenant.id).then((summary) => {
      if (current) setUsage(summary);
    }).catch((cause) => {
      if (current) setUsageError(cause instanceof Error ? cause.message : 'Could not load firm usage.');
    }).finally(() => {
      if (current) setUsageLoading(false);
    });
    return () => { current = false; };
  }, [tenant.id]);
  const checks = [
    { id: 'gemini', label: 'Gemini Live', value: integrations.gemini?.configured },
    { id: 'cartesia', label: 'Cartesia voice', value: integrations.cartesia?.configured },
    { id: 'calcom', label: 'Cal.com', value: integrations.calcom?.configured },
    { id: 'supabase', label: 'Firm Supabase database', value: integrations.supabase?.configured },
  ];
  const ready = checks.filter((item) => item.value).length;
  const yesNo = (value: boolean | null) => value === null ? 'Not reported' : value ? 'Yes' : 'No';
  const talkTime = (seconds: number) => {
    const totalMinutes = Math.floor(seconds / 60);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return hours ? `${hours}h ${minutes}m` : `${totalMinutes}m`;
  };
  const periodLabel = usage?.periodStart && !Number.isNaN(Date.parse(usage.periodStart))
    ? `Since ${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(usage.periodStart))} · last 30 days`
    : 'Last 30 days';
  return <><div className="overview-grid"><section className="panel readiness-panel"><div className="panel-head"><div><div className="eyebrow">SERVICE CONFIGURATION</div><h2>Intake stack</h2></div><div className="readiness-score"><strong>{ready}<small>/4</small></strong><span>CONFIGURED</span></div></div><div className="readiness-list">{checks.map((item) => <div className="readiness-row" key={item.id}><span className={`provider-icon ${item.id}`}><i /></span><span className="provider-name">{item.label}</span><span className={`readiness-state ${item.value ? 'ok' : ''}`}><i />{item.value ? 'Configured' : 'Needs setup'}</span></div>)}</div><button className="text-link" onClick={() => go('integrations')}>Open provider connections <ChevronRight size={15} /></button></section><section className="panel test-panel"><div className="eyebrow">BROWSER TEST</div><div className="test-visual"><div className="test-orbit"><Mic2 size={24} /></div><div className="test-wave"><i /><i /><i /><i /><i /><i /><i /><i /><i /><i /><i /></div></div><h2>Try a conversation</h2><p>Check the greeting, audio quality, and escalation flow before phone integration.</p><button className="button secondary" onClick={() => go('voice')}>Open voice test <ChevronRight size={15} /></button></section></div>
    <section className="panel deployment-panel"><div className="panel-head"><div><div className="eyebrow">USAGE SUMMARY</div><h2>Last 30 days</h2></div><span className="mini-badge">{usage ? periodLabel : '30-day period'}</span></div>{usageLoading ? <div className="readiness-list"><div className="readiness-row"><span className="provider-name">Loading firm usage…</span></div></div> : usageError ? <div className="alert error">{usageError}</div> : usage && usage.calls === 0 && usage.appointments === 0 && usage.escalationCount === 0 && usage.talkSeconds === 0 ? <div className="panel empty-activity"><CalendarDays size={20} /><span>No usage recorded for this period.</span></div> : usage ? <div className="readiness-list"><div className="readiness-row"><span className="provider-name">Calls</span><span className="readiness-state">{usage.calls.toLocaleString()}</span></div><div className="readiness-row"><span className="provider-name">Consultations</span><span className="readiness-state">{usage.appointments.toLocaleString()}</span></div><div className="readiness-row"><span className="provider-name">Handoffs</span><span className="readiness-state">{usage.escalationCount.toLocaleString()}</span></div><div className="readiness-row"><span className="provider-name">Talk time</span><span className="readiness-state">{talkTime(usage.talkSeconds)}</span></div></div> : null}</section>
    <section className="panel deployment-panel"><div className="panel-head"><div><div className="eyebrow">SHARED VERCEL RUNTIME</div><h2>Voice runtime and configuration</h2></div><button className="button secondary" onClick={() => void refreshDeployment()} disabled={refreshing}>{refreshing ? 'Checking…' : 'Refresh status'}</button></div><div className="readiness-list"><div className="readiness-row"><span className="provider-name">Shared deployment</span><span className="readiness-state ok"><i />Active</span></div><div className="readiness-row"><span className="provider-name">Firm configuration</span><span className={`readiness-state ${deployment.runtimeReady ? 'ok' : ''}`}><i />{deployment.runtimeReady === null ? 'Not checked' : deployment.runtimeReady ? 'Ready' : 'Needs setup'}</span></div><div className="readiness-row"><span className="provider-name">Runtime status</span><span className="readiness-state">{deployment.status}</span></div></div><div className="privacy-note"><ShieldCheck size={16} /><span>All firms use the same Python/Pipecat voice function in this Vercel project. Adding a firm does not create a separate service or deployment. On the current Vercel Hobby plan, a WebSocket session is limited to about five minutes.</span></div>{deployment.runtimeReady === false && <div className="alert warning provider-setup-warning"><strong>Voice setup needs attention.</strong><span>{deployment.message || 'One or more provider connections or the firm database schema needs to be configured.'}</span><button className="button secondary" onClick={() => go('integrations')}>Open provider connections <ChevronRight size={15} /></button></div>}{deployment.error && <div className="alert error">Runtime status: {deployment.error}</div>}</section>
    <div className="section-title-row"><div><div className="eyebrow">LATEST ACTIVITY</div><h2>Recent calls</h2></div><button className="text-link" onClick={() => go('calls')}>View call history <ChevronRight size={15} /></button></div>{activityError && <div className="alert error">{activityError}</div>}{callsLoading ? <div className="panel empty-activity"><span>Loading recent calls…</span></div> : activityError && !calls.length ? null : <><CallTable rows={calls.slice(0, 5)} />{!calls.length && <div className="panel empty-activity"><CalendarDays size={20} /><span>No enquiry calls recorded yet. Start a browser voice test to see activity here.</span></div>}</>}</>;
}

function FirmSetup({ tenant, onUpdate }: { tenant: Company; onUpdate: (next: Company) => void }) {
  const config = tenant.receptionist_config as Company['receptionist_config'] & { knowledge_base?: string; practice_areas?: string[]; jurisdictions?: string[]; profile_needs_setup?: boolean };
  const [greeting, setGreeting] = useState(config?.greeting || 'Thank you for calling. How can I help you today?');
  const [voiceOutputMode, setVoiceOutputMode] = useState<'native' | 'cartesia'>(config?.voice_output_mode === 'cartesia' ? 'cartesia' : 'native');
  const [knowledgeBase, setKnowledgeBase] = useState(config?.knowledge_base || '');
  const [practiceAreas, setPracticeAreas] = useState((config?.practice_areas ?? []).join(', '));
  const [jurisdictions, setJurisdictions] = useState((config?.jurisdictions ?? []).join(', '));
  const [faqs, setFaqs] = useState((config?.faqs ?? []).map((faq) => `${faq.question}\n${faq.answer}`).join('\n\n'));
  const [timezone, setTimezone] = useState(tenant.timezone || 'America/New_York');
  const [workingHours, setWorkingHours] = useState(config?.working_hours || DEFAULT_WORKING_HOURS);
  const [notice, setNotice] = useState('');
  const [saving, setSaving] = useState(false);
  useEffect(() => { const nextConfig = tenant.receptionist_config as typeof config; setGreeting(nextConfig?.greeting || 'Thank you for calling. How can I help you today?'); setVoiceOutputMode(nextConfig?.voice_output_mode === 'cartesia' ? 'cartesia' : 'native'); setKnowledgeBase(nextConfig?.knowledge_base || ''); setPracticeAreas((nextConfig?.practice_areas ?? []).join(', ')); setJurisdictions((nextConfig?.jurisdictions ?? []).join(', ')); setTimezone(tenant.timezone || 'America/New_York'); setWorkingHours(nextConfig?.working_hours || DEFAULT_WORKING_HOURS); setFaqs((nextConfig?.faqs ?? []).map((faq) => `${faq.question}\n${faq.answer}`).join('\n\n')); }, [tenant.id, tenant.name, tenant.timezone, tenant.receptionist_config]);
  async function save() {
    setSaving(true); setNotice('');
    try {
      const entries = faqs.split(/\n\s*\n/).map((block) => block.split('\n').map((line) => line.trim()).filter(Boolean)).filter((lines) => lines.length >= 2).map((lines) => ({ question: lines[0], answer: lines.slice(1).join(' ') }));
      const next = await api.updateTenant(tenant.id, { timezone, receptionist_config: { ...tenant.receptionist_config, firm_name: tenant.name, practice_areas: practiceAreas.split(',').map((item) => item.trim()).filter(Boolean), jurisdictions: jurisdictions.split(',').map((item) => item.trim()).filter(Boolean), greeting, knowledge_base: knowledgeBase, voice_output_mode: voiceOutputMode, faqs: entries, working_hours: workingHours, transfer_enabled: true } });
      onUpdate(next);
      setNotice(voiceOutputMode !== (tenant.receptionist_config.voice_output_mode ?? 'native')
        ? 'Settings saved. The speech provider change will apply to new calls.'
        : 'Reception settings saved.');
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : 'Could not save reception settings.');
    }
    finally { setSaving(false); }
  }
  return <div className="settings-layout">{config?.profile_needs_setup === true && <div className="alert">We recovered this clinic’s original ID from its own call or consultation records, so its existing operational history remains attached. Its old profile settings were not available; complete the firm profile and save it here.</div>}<section className="panel settings-main"><div className="panel-head"><div><div className="eyebrow">CLIENT INTAKE EXPERIENCE</div><h2>Intake instructions</h2></div><span className="mini-badge">{tenant.business_type === 'law_firm' || tenant.business_type === 'water_leak_repair' ? 'Law Firm' : tenant.business_type.replaceAll('_', ' ')}</span></div><label className="field-label">Phone greeting<span>What callers hear when the assistant answers.</span></label><textarea className="textarea greeting-input" value={greeting} maxLength={800} onChange={(event) => setGreeting(event.target.value)} /><label className="field-label">Voice provider<span>Gemini mode uses Gemini for speech recognition and speech output. Cartesia mode uses Cartesia Ink for recognition and Cartesia for speech output; Gemini still powers conversation reasoning.</span></label><select className="select-field" value={voiceOutputMode} onChange={(event) => setVoiceOutputMode(event.target.value as 'native' | 'cartesia')}><option value="cartesia">Cartesia Ink + Sonic</option><option value="native">Gemini speech recognition + speech output (recommended)</option></select><label className="field-label">Practice areas<span>Comma-separated practice areas the firm handles, for example commercial litigation, family law, or estate planning.</span></label><input className="input-field" value={practiceAreas} onChange={(event) => setPracticeAreas(event.target.value)} placeholder="Commercial litigation, family law, estate planning" /><label className="field-label">Jurisdictions served<span>List only the courts, states, provinces or countries where the firm is authorized to practise.</span></label><input className="input-field" value={jurisdictions} onChange={(event) => setJurisdictions(event.target.value)} placeholder="New York, New Jersey, US federal courts" /><label className="field-label">Firm-approved intake guidance<span>Policies, consultation fees, office locations, conflict-screening steps, and information the assistant may safely share. Do not include client-confidential information.</span></label><textarea className="textarea faq-input" value={knowledgeBase} onChange={(event) => setKnowledgeBase(event.target.value)} placeholder="Add firm-approved information the intake assistant may share without giving legal advice." /><div className="field-label">Weekly consultation hours <span>These dashboard hours control which consultation times the receptionist can offer.</span></div><WorkingHoursEditor value={workingHours} onChange={setWorkingHours} /><label className="field-label">Frequently asked questions<span>Separate each entry with a blank line. Put the question first, then the answer.</span></label><textarea className="textarea faq-input" placeholder={'Do you offer an initial consultation?\nWe recommend booking ahead so we can find a time that works for you.\n\nWhat jurisdictions does the firm serve?\nA member of the firm can confirm whether your matter falls within its practice areas.'} value={faqs} onChange={(event) => setFaqs(event.target.value)} /><div className="settings-footer">{notice && <span className="inline-notice">{notice}</span>}<button className="button primary" onClick={() => void save()} disabled={saving}>{saving ? 'Saving…' : 'Save firm intake setup'}</button></div></section><aside className="panel settings-aside"><div className="eyebrow">FIRM PROFILE</div><h2>{tenant.name}</h2><label className="field-label">Firm time zone (IANA)<span>Enter the firm's local IANA time zone. New firms default to Eastern Time and can be changed here.</span></label><input className="input-field" value={timezone} onChange={(event) => setTimezone(event.target.value.trim())} placeholder="America/New_York" /><div className="privacy-note"><ShieldCheck size={16} /><span>Changes apply to the active firm. Only authorized firm administrators can edit this setup.</span></div></aside></div>;
}

const emptyProviderFields = () => ({ geminiApiKey: '', cartesiaApiKey: '', cartesiaVoiceId: '', calcomApiKey: '', calcomEventTypeId: '', calcomEventTypeSlug: '', calcomUsername: '', calcomTeamSlug: '', accountSid: '', authToken: '', phoneNumber: '', supabaseUrl: '', supabaseSecretKey: '', supabaseManagementToken: '' });
type ProviderFields = ReturnType<typeof emptyProviderFields>;

function Integrations({ tenant }: { tenant: Company }) {
  const [statuses, setStatuses] = useState<Record<string, IntegrationStatus>>({});
  const [supabaseStatus, setSupabaseStatus] = useState<{ configured: boolean; projectRef?: string; schemaVersion?: number; lastVerifiedAt?: string }>({ configured: false });
  const [provider, setProvider] = useState(tenant.connectionStatus === 'disconnected' ? 'supabase' : 'gemini');
  const [fields, setFields] = useState<ProviderFields>(emptyProviderFields());
  const [notice, setNotice] = useState('');
  const [saving, setSaving] = useState(false);
  const [upgradeToken, setUpgradeToken] = useState('');
  const [upgrading, setUpgrading] = useState(false);
  const [integrationTestRun, setIntegrationTestRun] = useState<IntegrationTestRun | null>(null);
  const [integrationTestRunning, setIntegrationTestRunning] = useState(false);

  async function runIntegrationSuite(includeBookingTest: boolean) {
    if (integrationTestRunning) return;
    if (includeBookingTest && !window.confirm(
      'Run a real Cal.com booking round-trip in this firm’s TEST calendar? This creates one synthetic consultation using example.com contact details, then cancels it immediately. Cal.com may still send provider notifications or trigger webhooks. Continue only when this firm is connected to a test calendar.',
    )) return;
    setIntegrationTestRunning(true);
    setIntegrationTestRun(null);
    setNotice('');
    try {
      const result = await api.runIntegrationTests(tenant.id, includeBookingTest);
      setIntegrationTestRun(result);
      if (result.cleanupRequired) {
        setNotice('A test booking could not be confirmed as cancelled. Review its booking UID in the results and remove it from Cal.com.');
      } else if (!result.ok) {
        setNotice('One or more integration checks failed. Review the individual results below.');
      } else {
        setNotice(includeBookingTest
          ? 'All requested checks passed, including the synthetic booking cancellation.'
          : 'Safe provider checks completed. No calendar booking was created.');
      }
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : 'The integration test run could not be completed.');
    } finally {
      setIntegrationTestRunning(false);
    }
  }

  async function refresh() {
    const nextSupabase = await api.supabaseStatus(tenant.id);
    setSupabaseStatus(nextSupabase);
    if (!nextSupabase.configured) {
      setStatuses({});
      setProvider('supabase');
      return;
    }
    const nextStatuses = await api.integrations(tenant.id);
    setStatuses(nextStatuses);
  }

  useEffect(() => {
    let current = true;
    void Promise.all([api.supabaseStatus(tenant.id), api.integrations(tenant.id)])
      .then(([nextSupabase, nextStatuses]) => {
        if (!current) return;
        setSupabaseStatus(nextSupabase);
        setStatuses(nextStatuses);
        if (nextSupabase.configured && (nextSupabase.schemaVersion ?? 0) < 3) setProvider('supabase');
      })
      .catch((cause) => {
        if (current) setNotice(cause instanceof Error ? cause.message : 'Could not load provider connection statuses.');
      });
    return () => { current = false; };
  }, [tenant.id]);

  const providerInfo: Record<string, { title: string; description: string }> = {
    gemini: { title: 'Gemini', description: 'Conversation reasoning and, in Gemini speech mode, speech recognition and speech output.' },
    cartesia: { title: 'Cartesia voice', description: 'Cartesia Ink speech recognition and Cartesia Sonic speech output. Gemini still handles conversation reasoning.' },
    calcom: { title: 'Cal.com (optional)', description: 'External consultation booking. Dashboard working hours remain the availability source of truth.' },
    twilio: { title: 'Twilio credentials', description: 'Credential storage only. Phone transport is not currently connected or enabled.' },
  };
  const providers = [
    { id: 'gemini', label: providerInfo.gemini.title },
    { id: 'cartesia', label: providerInfo.cartesia.title },
    { id: 'calcom', label: providerInfo.calcom.title },
    { id: 'supabase', label: 'Firm Supabase database' },
    { id: 'twilio', label: providerInfo.twilio.title },
  ];

  async function save(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    setNotice('');
    let keyFields: string[] = [];
    let payload: Record<string, unknown> = {};
    if (provider === 'supabase') {
      try {
        const result = await api.connectSupabase(
          tenant.id,
          fields.supabaseUrl.trim(),
          fields.supabaseSecretKey,
          tenant,
          fields.supabaseManagementToken.trim(),
        );
        setFields({ ...fields, supabaseUrl: '', supabaseSecretKey: '', supabaseManagementToken: '' });
        await refresh();
        setNotice(result.message);
      } catch (cause) {
        setNotice(cause instanceof Error ? cause.message : 'Could not connect this firm’s Supabase project.');
      } finally {
        setSaving(false);
      }
      return;
    }
    if (provider === 'gemini') {
      keyFields = ['geminiApiKey'];
      payload = { apiKey: fields.geminiApiKey.trim() };
    }
    if (provider === 'cartesia') {
      keyFields = ['cartesiaApiKey'];
      payload = { apiKey: fields.cartesiaApiKey.trim(), voiceId: fields.cartesiaVoiceId.trim() };
    }
    if (provider === 'calcom') {
      keyFields = ['calcomApiKey'];
      payload = {
        apiKey: fields.calcomApiKey.trim(),
        eventTypeId: fields.calcomEventTypeId.trim() ? Number(fields.calcomEventTypeId) : null,
        eventTypeSlug: fields.calcomEventTypeSlug.trim(),
        username: fields.calcomUsername.trim(),
        teamSlug: fields.calcomTeamSlug.trim(),
      };
    }
    if (provider === 'twilio') {
      keyFields = ['accountSid', 'authToken'];
      payload = { accountSid: fields.accountSid.trim(), authToken: fields.authToken.trim(), phoneNumber: fields.phoneNumber.trim() };
    }
    try {
      await api.updateIntegration(tenant.id, provider, payload);
      const next = { ...fields };
      keyFields.forEach((key) => { next[key as keyof ProviderFields] = ''; });
      if (provider === 'calcom') {
        next.calcomEventTypeId = '';
        next.calcomEventTypeSlug = '';
        next.calcomUsername = '';
        next.calcomTeamSlug = '';
      }
      if (provider === 'cartesia') next.cartesiaVoiceId = '';
      if (provider === 'twilio') next.phoneNumber = '';
      setFields(next);
      await refresh();
      setNotice(provider === 'twilio'
        ? 'Credentials saved securely, but Twilio phone calling remains disabled.'
        : 'Provider settings saved securely. The new credentials apply to future voice sessions.');
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : 'Could not save provider configuration. Check the fields and try again.');
    } finally {
      setSaving(false);
    }
  }

  async function upgradeSchema(event: React.FormEvent) {
    event.preventDefault();
    if (upgrading || !upgradeToken.trim()) return;
    setUpgrading(true);
    setNotice('');
    try {
      const result = await api.upgradeSupabaseSchema(tenant.id, upgradeToken.trim());
      setUpgradeToken('');
      await refresh();
      setNotice(result.message);
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : 'Could not upgrade this firm database. Check the Management API token permissions and retry.');
    } finally {
      setUpgrading(false);
    }
  }

  async function disconnectSupabase() {
    if (!window.confirm('Disconnect this firm’s shared Supabase connection on every device? No database or records will be deleted, but all devices will lose access until it is reconnected.')) return;
    setSaving(true);
    setNotice('');
    try {
      const result = await api.disconnectSupabase(tenant.id);
      await refresh();
      setNotice(result.message);
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : 'Could not disconnect Supabase.');
    } finally {
      setSaving(false);
    }
  }

  const isConfigured = (key: string) => key === 'supabase' ? supabaseStatus.configured : statuses[key]?.configured;
  const secretInput = (key: keyof ProviderFields, label: string) =>
    <label className="form-field" key={key}>
      <span>{label}</span>
      <input
        type="password"
        autoComplete="new-password"
        value={fields[key]}
        onChange={(event) => setFields({ ...fields, [key]: event.target.value })}
        placeholder="Enter a replacement to rotate; leave blank to keep the saved value"
      />
    </label>;
  const textInput = (key: keyof ProviderFields, label: string, placeholder?: string) =>
    <label className="form-field" key={key}>
      <span>{label}</span>
      <input
        type="text"
        autoComplete="off"
        value={fields[key]}
        onChange={(event) => setFields({ ...fields, [key]: event.target.value })}
        placeholder={placeholder ?? `Enter ${label.toLowerCase()}`}
      />
    </label>;

  return <div className="integrations-layout">
    <section className="panel provider-list">
      <div className="panel-head">
        <div><div className="eyebrow">PROVIDER CONFIGURATION</div><h2>Provider status</h2></div>
      </div>
      {providers.map((item) => <button
        key={item.id}
        className={`integration-row ${provider === item.id ? 'selected' : ''}`}
        onClick={() => { setProvider(item.id); setNotice(''); }}
      >
        <span className={`provider-icon ${item.id}`}><i /></span>
        <span className="integration-row-text">
          <strong>{item.label}</strong>
          <small>{item.id === 'supabase' ? 'Database connection and schema upgrades.' : providerInfo[item.id]?.description}</small>
        </span>
        <span className={`readiness-state ${isConfigured(item.id) && !(item.id === 'supabase' && (supabaseStatus.schemaVersion ?? 0) < 3) ? 'ok' : ''}`}><i />{item.id === 'supabase' && supabaseStatus.configured && (supabaseStatus.schemaVersion ?? 0) < 3 ? 'Upgrade required' : isConfigured(item.id) ? 'Configured' : 'Needs setup'}</span>
      </button>)}
    </section>

    <section className="panel integration-form">
      <div className="eyebrow">MANAGE EXISTING FIRM CONNECTIONS</div>
      <h2>{provider === 'supabase' ? 'Firm Supabase database' : providerInfo[provider].title}</h2>
      <p>{provider === 'supabase'
        ? 'Upgrade the connected database or rotate its URL and secret key. You do not need to recreate the law firm or receptionist. Existing records stay in the firm’s Supabase project.'
        : providerInfo[provider].description}</p>
      {notice && <div className="integration-notice" role="status" aria-live="polite">{notice}</div>}

      <section className="connection-rotation-section integration-test-lab">
        <div className="eyebrow">AUTOMATED DIAGNOSTICS</div>
        <h3>Integration test lab</h3>
        <p>Run checks against this firm’s own saved connections. The safe suite verifies Supabase read/write, Gemini generation, Cartesia TTS plus Ink-2 speech recognition, and Cal.com availability. Provider keys stay on the server and are never returned to the browser.</p>
        <div className="modal-actions integration-test-actions">
          <button type="button" className="button primary" disabled={integrationTestRunning || saving || upgrading || tenant.connectionStatus === 'disconnected'} onClick={() => void runIntegrationSuite(false)}>
            {integrationTestRunning ? 'Running provider checks…' : 'Run safe integration checks'}
          </button>
          <button type="button" className="button secondary" disabled={integrationTestRunning || saving || upgrading || tenant.connectionStatus === 'disconnected'} onClick={() => void runIntegrationSuite(true)}>
            Run booking round-trip
          </button>
        </div>
        <small>Provider checks use a few Gemini tokens and short Cartesia TTS/STT samples, which may consume provider credits. The booking round-trip uses synthetic test contact details; Cal.com may still send email or webhook notifications. The runner cancels the booking immediately and reports any cleanup failure.</small>
        {integrationTestRun && <div className="readiness-list integration-test-results" aria-live="polite">
          <div className="readiness-row">
            <span className="provider-name">Test run {integrationTestRun.runId.slice(0, 8)}</span>
            <span className={`readiness-state ${integrationTestRun.ok ? 'ok' : ''}`}>
              <i />{integrationTestRun.ok ? 'Passed' : 'Needs attention'}
            </span>
          </div>
          {integrationTestRun.results.map((result) => <div className="readiness-row" key={`${integrationTestRun.runId}-${result.id}`}>
            <span className="provider-name">{result.label}<small>{result.message}</small></span>
            <span className={`readiness-state ${result.status === 'passed' ? 'ok' : result.status === 'failed' ? 'failed' : ''}`}>
              <i />{result.status === 'passed' ? 'Passed' : result.status === 'failed' ? 'Failed' : 'Skipped'}
              <small>{result.durationMs} ms</small>
            </span>
          </div>)}
          {integrationTestRun.cleanupRequired && <div className="alert error">A synthetic Cal.com booking may still be active. Use the booking UID or synthetic attendee email shown in the failed booking result to find and cancel it manually.</div>}
        </div>}
        {integrationTestRunning && <div className="login-progress" role="status" aria-live="polite">Checking the firm database and provider APIs. No real caller information is used.</div>}
      </section>

      {provider === 'supabase' ? <>
        <div className="readiness-row">
          <span className="provider-name">Connection status</span>
          <span className={`readiness-state ${supabaseStatus.configured ? 'ok' : ''}`}><i />{supabaseStatus.configured ? 'Verified' : 'Not connected'}</span>
        </div>
        {supabaseStatus.configured && <div className="readiness-list">
          <div className="readiness-row"><span className="provider-name">Project reference</span><span className="readiness-state">{supabaseStatus.projectRef}</span></div>
          <div className="readiness-row"><span className="provider-name">CounselDesk firm schema</span><span className={`readiness-state ${(supabaseStatus.schemaVersion ?? 0) >= 3 ? 'ok' : ''}`}>v{supabaseStatus.schemaVersion}{(supabaseStatus.schemaVersion ?? 0) >= 3 ? ' · Voice compatible' : ' · Upgrade required'}</span></div>
          {supabaseStatus.lastVerifiedAt && <div className="readiness-row"><span className="provider-name">Last verified</span><span className="readiness-state">{new Date(supabaseStatus.lastVerifiedAt).toLocaleString()}</span></div>}
        </div>}

        {supabaseStatus.configured && (supabaseStatus.schemaVersion ?? 0) < 3 && <section className="schema-upgrade-card">
          <div className="eyebrow">REQUIRED BEFORE VOICE TESTS</div>
          <h3>Upgrade this existing firm database to v3</h3>
          <p>This applies the missing migration to the database already connected to this firm. It does not recreate the law firm, receptionist, integration credentials, call history or consultation records. You only need a one-time Supabase Management API token; the existing project URL and secret key are reused automatically.</p>
          <form onSubmit={(event) => void upgradeSchema(event)}>
            <label className="form-field">
              <span>One-time Supabase Management API token</span>
              <input type="password" autoComplete="new-password" value={upgradeToken} onChange={(event) => setUpgradeToken(event.target.value)} placeholder="Paste the project-scoped sbp_… token" required />
            </label>
            <small>Create it in <a href="https://supabase.com/dashboard/account/tokens" target="_blank" rel="noopener noreferrer">Supabase Access Tokens</a> with both <code>database_migrations_read</code> and <code>database_migrations_write</code> permissions. The token is used only for this request and is never stored.</small>
            <div className="form-bottom">
              
              <button type="submit" className="button primary" disabled={upgrading || !upgradeToken.trim()}>{upgrading ? 'Applying migration…' : 'Upgrade database to v3'}</button>
            </div>
          </form>
        </section>}
        {supabaseStatus.configured && (supabaseStatus.schemaVersion ?? 0) >= 3 && <div className="privacy-note"><ShieldCheck size={16} /><span>This firm database is at schema v{supabaseStatus.schemaVersion} and is compatible with voice call logging.</span></div>}

        <section className="connection-rotation-section">
          <div className="eyebrow">DATABASE CONNECTION</div>
          <h3>{supabaseStatus.configured ? 'Change the Supabase project or rotate its key' : 'Connect this firm’s Supabase project'}</h3>
          <p>Only use these fields when the project URL or project secret/service-role key has changed. A schema upgrade above does not require re-entering them.</p>
          <form onSubmit={(event) => void save(event)}>
            <label className="form-field"><span>Supabase project URL</span><input required type="url" autoComplete="url" value={fields.supabaseUrl} onChange={(event) => setFields({ ...fields, supabaseUrl: event.target.value })} placeholder="https://your-project-ref.supabase.co" /></label>
            <label className="form-field"><span>Supabase project secret/service-role key</span><input required type="password" autoComplete="new-password" value={fields.supabaseSecretKey} onChange={(event) => setFields({ ...fields, supabaseSecretKey: event.target.value })} placeholder="Enter the current or replacement project key" /></label>
            <label className="form-field"><span>Optional one-time Management API token</span><input type="password" autoComplete="new-password" value={fields.supabaseManagementToken} onChange={(event) => setFields({ ...fields, supabaseManagementToken: event.target.value })} placeholder="Only needed if the destination project is below schema v3" /></label>
            <small>Changing this connection does not copy or delete records in either Supabase project. To keep the current database, leave this section alone and use the separate schema-upgrade action above.</small>
            <div className="form-bottom">
              
              <button className="button primary" disabled={saving}>{saving ? 'Verifying…' : supabaseStatus.configured ? 'Verify and save database connection' : 'Verify and connect database'}</button>
            </div>
          </form>
        </section>
        {supabaseStatus.configured && <div className="modal-actions"><button className="button ghost" disabled={saving} onClick={() => void disconnectSupabase()}>Disconnect shared connection</button></div>}
        <div className="secret-footnote"><ShieldCheck size={15} />The one-time migration token is never saved. Database keys are encrypted in the shared server-side registry and are never returned to the browser.</div>
      </> : <>
        {provider === 'calcom' && <div className="privacy-note"><ShieldCheck size={16} /><span>Use a numeric event type ID, or an event slug with either the owner’s username or the team slug. A slug alone cannot identify a Cal.com calendar.</span></div>}
        {provider === 'twilio' && <><div className="alert">Credentials only — not connected.</div><div className="privacy-note"><ShieldCheck size={16} /><span>This app does not validate or use these credentials, call Twilio, configure webhooks, route phone calls, or enable phone transport. Phone integration remains disconnected.</span></div></>}
        <div className="privacy-note"><ShieldCheck size={16} /><span>Credentials can be changed after the receptionist is created. Enter a replacement in a secret field; leave it blank to keep the current saved key. The application never displays stored secret values.</span></div>
        <form onSubmit={(event) => void save(event)}>
          {provider === 'gemini' && secretInput('geminiApiKey', 'Gemini API key')}
          {provider === 'cartesia' && <>{secretInput('cartesiaApiKey', 'Cartesia API key')}{textInput('cartesiaVoiceId', 'Cartesia voice ID')}</>}
          {provider === 'calcom' && <>{secretInput('calcomApiKey', 'Cal.com API key')}{textInput('calcomEventTypeId', 'Numeric event type ID', 'e.g. 12345')}{textInput('calcomEventTypeSlug', 'Event type slug', 'Use with a username or team slug')}{textInput('calcomUsername', 'Cal.com username')}{textInput('calcomTeamSlug', 'Cal.com team slug')}</>}
          {provider === 'twilio' && <>{secretInput('accountSid', 'TWILIO_ACCOUNT_SID')}{secretInput('authToken', 'TWILIO_AUTH_TOKEN')}{textInput('phoneNumber', 'TWILIO_PHONE_NUMBER', '+15551234567')}</>}
          <div className="form-bottom"><button className="button primary" disabled={saving}>{saving ? 'Saving…' : provider === 'twilio' ? 'Save credentials' : 'Save connection'}</button></div>
        </form>
        <div className="secret-footnote"><ShieldCheck size={15} />Secret fields are blank on load; stored values are never returned or displayed.</div>
      </>}
    </section>
  </div>;
}

function CallActivity({ tenant }: { tenant: Company }) {
  const [rows, setRows] = useState<any[]>([]);
  const [error, setError] = useState('');
  useEffect(() => { void api.calls(tenant.id).then(setRows).catch((cause) => setError(cause.message)); }, [tenant.id]);
  return <><div className="panel call-list-panel"><div className="panel-head"><div><div className="eyebrow">CALL HISTORY</div><h2>Recent sessions</h2></div><span className="mini-badge">{rows.length} RECORDS</span></div>{error && <div className="alert error">{error}</div>}<CallTable rows={rows} /></div><div className="privacy-note full-note"><ShieldCheck size={16} /><span>Conversation text can contain personal information. Raw browser audio is not recorded. Define retention and consent before using real prospective-client and consultation data.</span></div></>;
}

function CallTable({ rows }: { rows: any[] }) {
  if (!rows.length) return <div className="table-empty"><Activity size={18} /><span>No call activity yet.</span></div>;
  return <div className="table-wrap"><table><thead><tr><th>SESSION</th><th>TRANSPORT</th><th>STARTED</th><th>STATUS</th></tr></thead><tbody>{rows.map((row) => <tr key={row.id}><td><span className="call-id">{row.id.slice(0, 8).toUpperCase()}</span>{row.transfer_requested && <span className="transfer-tag">HANDOFF</span>}</td><td>{row.transport === 'browser' ? 'Browser test' : 'Twilio'}</td><td>{new Date(row.started_at).toLocaleString()}</td><td><span className={`call-state ${row.status === 'completed' ? 'done' : row.status === 'transfer_requested' ? 'attention' : 'live'}`}><i />{row.status.replaceAll('_', ' ')}</span></td></tr>)}</tbody></table></div>;
}

const WEEK_DAYS = [{ key: 'mon', label: 'Monday' }, { key: 'tue', label: 'Tuesday' }, { key: 'wed', label: 'Wednesday' }, { key: 'thu', label: 'Thursday' }, { key: 'fri', label: 'Friday' }, { key: 'sat', label: 'Saturday' }, { key: 'sun', label: 'Sunday' }];
const DEFAULT_WORKING_HOURS = Object.fromEntries(WEEK_DAYS.map((day, index) => [day.key, { enabled: index < 5, start: '09:00', end: '17:00' }])) as Record<string, { enabled: boolean; start: string; end: string }>;
function WorkingHoursEditor({ value, onChange }: { value: Record<string, { enabled: boolean; start: string; end: string }>; onChange: (next: Record<string, { enabled: boolean; start: string; end: string }>) => void }) {
  return <div className="working-hours-editor">{WEEK_DAYS.map((day) => {
    const hours = value?.[day.key] ?? { enabled: false, start: '09:00', end: '17:00' };
    return <div className="working-hours-row" key={day.key}><label className="working-hours-day"><input type="checkbox" checked={hours.enabled} onChange={(event) => onChange({ ...value, [day.key]: { ...hours, enabled: event.target.checked } })} /><span>{day.label}</span></label><input aria-label={day.label + ' opening time'} type="time" value={hours.start} disabled={!hours.enabled} onChange={(event) => onChange({ ...value, [day.key]: { ...hours, start: event.target.value } })} /><span>to</span><input aria-label={day.label + ' closing time'} type="time" value={hours.end} disabled={!hours.enabled} onChange={(event) => onChange({ ...value, [day.key]: { ...hours, end: event.target.value } })} /></div>;
  })}</div>;
}
function ConnectExistingClinicModal({ onClose, onConnect, onOpenWorkspace }: {
  onClose: () => void;
  onConnect: (url: string, secretKey: string, managementToken: string) => Promise<Company>;
  onOpenWorkspace: () => void;
}) {
  const [url, setUrl] = useState('');
  const [secretKey, setSecretKey] = useState('');
  const [managementToken, setManagementToken] = useState('');
  const [error, setError] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [connected, setConnected] = useState<Company | null>(null);
  const mountedRef = React.useRef(true);
  const closeRef = React.useRef<() => void>(() => undefined);

  function requestClose() {
    if (connecting) return;
    if ((url || secretKey || managementToken) && !connected && !window.confirm('Close without connecting this clinic? The entered connection details will be discarded.')) return;
    onClose();
  }
  closeRef.current = requestClose;

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    mountedRef.current = true;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      mountedRef.current = false;
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (connecting || connected) return;
    setConnecting(true);
    setError('');
    try {
      const tenant = await onConnect(url.trim(), secretKey, managementToken.trim());
      if (mountedRef.current) setConnected(tenant);
    } catch (cause) {
      if (mountedRef.current) setError(cause instanceof Error ? cause.message : 'Could not connect this clinic. Check its Supabase URL, key and migrations.');
    } finally {
      if (mountedRef.current) setConnecting(false);
    }
  }

  return <div className="modal-backdrop" onClick={(event) => { if (event.target === event.currentTarget) requestClose(); }}>
    <section className="modal-card" role="dialog" aria-modal="true" aria-labelledby="connect-existing-title" aria-busy={connecting}>
      <div className="modal-head">
        <div>
          <div className="eyebrow">EXISTING CLINIC</div>
          <h2 id="connect-existing-title">{connected ? 'Clinic connected' : 'Connect an existing clinic'}</h2>
        </div>
        <button type="button" className="icon-button" onClick={requestClose} disabled={connecting} aria-label="Close"><X size={18} /></button>
      </div>
      {!connected ? <>
        <p>Enter the Supabase project URL and secret key for a clinic that already has CounselDesk data. Existing schema v2 databases can be upgraded automatically; provide a one-time Management API token to apply migration 0003. The app preserves the workspace ID and records and saves the encrypted connection in the shared firm registry for every device.</p>
        {error && <div className="alert error">{error}</div>}
        <form onSubmit={(event) => void submit(event)}>
          <label className="form-field"><span>Clinic Supabase project URL</span><input required type="url" value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://your-project-ref.supabase.co" autoComplete="url" /></label>
          <label className="form-field"><span>Clinic Supabase secret key (backend-only)</span><input required type="password" autoComplete="new-password" value={secretKey} onChange={(event) => setSecretKey(event.target.value)} placeholder="sb_secret_… or service_role JWT" /></label>
          <label className="form-field"><span>Supabase Management API token · schema upgrade only</span><input type="password" autoComplete="new-password" value={managementToken} onChange={(event) => setManagementToken(event.target.value)} placeholder="sbp_… (migrations read + write)" /><small>Required only for schema v2 or older. The token is used for this migration request only and is not saved.</small></label>
          <div className="privacy-note"><ShieldCheck size={16} /><span>The app verifies the existing workspace in this firm's own Supabase database, then stores its connection encrypted in the shared server-side registry. It is available to every authorized device; the raw key is never sent to browser storage.</span></div>
          <div className="modal-actions">
            <button type="button" className="button ghost" onClick={requestClose} disabled={connecting}>Cancel</button>
            <button type="submit" className="button primary" disabled={connecting || !url.trim() || !secretKey}>{connecting && <span className="button-spinner" aria-hidden="true" />}{connecting ? 'Verifying clinic…' : 'Connect clinic'}</button>
          </div>
          {connecting && <div className="login-progress" role="status" aria-live="polite">Verifying this project's schema and locating its existing clinic workspace.</div>}
        </form>
      </> : <>
        <div className="privacy-note"><ShieldCheck size={16} /><span>{connected.name} was found in its own Supabase project and its encrypted connection was saved to the shared firm registry.</span></div>
        <div className="readiness-list">
          <div className="readiness-row"><span className="provider-name">Clinic</span><span className="readiness-state ok"><i />{connected.name}</span></div>
          <div className="readiness-row"><span className="provider-name">Connection</span><span className="readiness-state">Verified and saved centrally</span></div>
          <div className="readiness-row"><span className="provider-name">Directory</span><span className="readiness-state">All authorized devices</span></div>
        </div>
        <div className="modal-actions">
          <button type="button" className="button primary" onClick={onOpenWorkspace}>Open clinic workspace</button>
          <button type="button" className="button ghost" onClick={onClose}>Close</button>
        </div>
      </>}
    </section>
  </div>;
}

function CreateFirmModal({ onClose, onCreate, onOpenFirm }: {
  onClose: () => void;
  onCreate: (input: {
    name: string;
    slug: string;
    timezone: string;
    receptionist_config: {
      firm_name: string;
      practice_areas: string[];
      jurisdictions: string[];
      greeting: string;
      knowledge_base: string;
      voice_output_mode: 'native' | 'cartesia';
      working_hours: Record<string, { enabled: boolean; start: string; end: string }>;
    };
    integrations: {
      geminiApiKey: string;
      cartesiaApiKey: string;
      cartesiaVoiceId: string;
      calcomApiKey: string;
      calcomEventTypeId: number | null;
      calcomEventTypeSlug: string;
      calcomUsername: string;
      calcomTeamSlug: string;
      supabaseUrl: string;
      supabaseSecretKey: string;
      supabaseManagementToken: string;
    };
  }) => Promise<Company>;
  onOpenFirm: () => void;
}) {
  const [name, setName] = useState('Northstar Legal Group');
  const [slug, setSlug] = useState('northstar-legal-group');
  const [timezone, setTimezone] = useState('America/New_York');
  const [practiceAreas, setPracticeAreas] = useState('');
  const [jurisdictions, setJurisdictions] = useState('');
  const [workingHours, setWorkingHours] = useState(DEFAULT_WORKING_HOURS);
  const [greeting, setGreeting] = useState('Thank you for calling Northstar Legal Group. Are you calling about a new legal matter or an existing matter?');
  const [knowledgeBase, setKnowledgeBase] = useState('Add firm-approved information only: practice-area descriptions, jurisdictions where the firm is authorized to practise, office locations, consultation fees, conflict-screening steps, intake policies, and approved next steps. Do not include confidential client details. The assistant must not provide legal advice or promise representation.');
  const [voiceOutputMode, setVoiceOutputMode] = useState<'native' | 'cartesia'>('native');
  const [geminiApiKey, setGeminiApiKey] = useState('');
  const [cartesiaApiKey, setCartesiaApiKey] = useState('');
  const [cartesiaVoiceId, setCartesiaVoiceId] = useState('');
  const [calcomApiKey, setCalcomApiKey] = useState('');
  const [calcomEventTypeId, setCalcomEventTypeId] = useState('');
  const [calcomEventTypeSlug, setCalcomEventTypeSlug] = useState('');
  const [calcomUsername, setCalcomUsername] = useState('');
  const [calcomTeamSlug, setCalcomTeamSlug] = useState('');
  const [supabaseUrl, setSupabaseUrl] = useState('');
  const [supabaseSecretKey, setSupabaseSecretKey] = useState('');
  const [supabaseManagementToken, setSupabaseManagementToken] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [createdTenant, setCreatedTenant] = useState<Company | null>(null);
  const [buildState, setBuildState] = useState<'idle' | 'live'>('idle');
  const [buildStatus, setBuildStatus] = useState('');
  const mountedRef = React.useRef(true);
  const closeRequestRef = React.useRef<() => void>(() => undefined);

  function requestClose() {
    if (saving) return;
    const message = createdTenant
      ? 'This receptionist has been saved in the shared Vercel deployment. Close this window?'
      : 'Discard this unfinished receptionist setup? Your entered details will be lost.';
    if (window.confirm(message)) onClose();
  }
  closeRequestRef.current = requestClose;

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    mountedRef.current = true;
    document.body.style.overflow = 'hidden';
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeRequestRef.current();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      mountedRef.current = false;
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  function changeName(value: string) {
    setName(value);
    setSlug(value.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''));
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (saving || createdTenant) return;
    setSaving(true);
    setError('');

    const hasEventId = calcomEventTypeId.trim().length > 0;
    const hasEventSlug = calcomEventTypeSlug.trim().length > 0;
    const eventTypeId = hasEventId ? Number(calcomEventTypeId.trim()) : null;
    const hasCalcomOwner = Boolean(calcomUsername.trim() || calcomTeamSlug.trim());

    if (hasEventId && (!/^\d+$/.test(calcomEventTypeId.trim()) || !Number.isSafeInteger(eventTypeId) || (eventTypeId ?? 0) <= 0)) {
      setError('Enter a valid positive whole-number Cal.com event type ID.');
      setSaving(false);
      return;
    }
    if ((hasEventId && hasEventSlug) || (hasEventSlug && Boolean(calcomUsername.trim()) === Boolean(calcomTeamSlug.trim())) || (!hasEventSlug && hasCalcomOwner)) {
      setError('Use a numeric Cal.com event type ID, or an event slug with exactly one username or team slug. You can also configure the calendar after creating the voice agent.');
      setSaving(false);
      return;
    }

    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format();
    } catch {
      setError('Enter a valid IANA time zone, such as America/New_York or Asia/Kolkata.');
      setSaving(false);
      return;
    }

    const invalidHoursDay = WEEK_DAYS.find((day) => {
      const hours = workingHours[day.key];
      return hours?.enabled && hours.start >= hours.end;
    });
    if (invalidHoursDay) {
      setError('Closing time must be after opening time on ' + invalidHoursDay.label + '.');
      setSaving(false);
      return;
    }

    let created: Company | null = null;
    try {
      created = await onCreate({
        name: name.trim(),
        slug: slug.trim(),
        timezone: timezone.trim(),
        receptionist_config: {
          firm_name: name.trim(),
          practice_areas: practiceAreas.split(',').map((item) => item.trim()).filter(Boolean),
          jurisdictions: jurisdictions.split(',').map((item) => item.trim()).filter(Boolean),
          greeting,
          knowledge_base: knowledgeBase,
          voice_output_mode: voiceOutputMode,
          working_hours: workingHours,
        },
        integrations: {
          geminiApiKey,
          cartesiaApiKey,
          cartesiaVoiceId,
          calcomApiKey,
          calcomEventTypeId: eventTypeId,
          calcomEventTypeSlug: calcomEventTypeSlug.trim(),
          calcomUsername: calcomUsername.trim(),
          calcomTeamSlug: calcomTeamSlug.trim(),
          supabaseUrl: supabaseUrl.trim(),
          supabaseSecretKey,
          supabaseManagementToken: supabaseManagementToken.trim(),
        },
      });
      if (mountedRef.current) {
        setSupabaseManagementToken('');
        setCreatedTenant(created);
        setBuildState('live');
        setBuildStatus('The firm database was provisioned, all three schema migrations were verified, and the receptionist settings were saved. Its voice agent uses the shared Vercel runtime; no separate deployment was created.');
      }
    } catch (cause) {
      if (mountedRef.current) setError(cause instanceof Error ? cause.message : 'Could not create the firm intake assistant. Check the details and try again.');
    } finally {
      if (mountedRef.current) setSaving(false);
    }
    // The shared Vercel voice function is deployed with the dashboard; no per-firm build is needed.
  }

  const secretField = (label: string, value: string, change: (value: string) => void, required = false) => <label className="form-field"><span>{label}</span><input type="password" autoComplete="new-password" value={value} onChange={(event) => change(event.target.value)} placeholder={required ? 'Required for this firm' : 'Leave blank to use a protected server default'} required={required} /></label>;

  return <div className="modal-backdrop" onClick={(event) => { if (event.target === event.currentTarget) requestClose(); }}>
    <section className="modal-card" role="dialog" aria-modal="true" aria-labelledby="create-tenant-title" aria-busy={saving}>
      <div className="modal-head">
        <div>
          <div className="eyebrow">NEW LAW FIRM</div>
          <h2 id="create-tenant-title">{createdTenant ? 'Receptionist configured' : 'Add law firm'}</h2>
        </div>
        <button type="button" className="icon-button" onClick={requestClose} disabled={saving} aria-label="Close"><X size={18} /></button>
      </div>
      {!createdTenant ? <>
        <p>Adds this law firm to the shared Vercel-hosted voice runtime and connects its own Supabase project. No separate application or voice deployment is created.</p>
        {error && <div className="alert error">{error}</div>}
        <form onSubmit={(event) => void submit(event)}>
          <section className="database-setup-section" aria-labelledby="firm-database-heading">
            <div className="eyebrow">STEP 1 · FIRM DATABASE</div>
            <h3 id="firm-database-heading">Connect this firm’s own Supabase project</h3>
            <p>Every receptionist uses a separate Supabase project. Enter this firm’s project URL and backend secret key here; these are not shared with another receptionist.</p>
            <div className="privacy-note"><ShieldCheck size={16} /><span>For a new or unprovisioned project, provide a project-scoped Supabase Management API token so CounselDesk can install its three migrations. The token is used only for this firm’s creation request. It is never saved, added to the shared Vercel environment, or sent to the voice runtime. Projects that already have CounselDesk schema version 3 do not need a token.</span></div>
            <label className="form-field"><span>Firm Supabase project URL</span><input required type="url" value={supabaseUrl} onChange={(event) => setSupabaseUrl(event.target.value)} placeholder="https://your-project-ref.supabase.co" autoComplete="url" /></label>
            {secretField('Firm Supabase secret key (backend-only)', supabaseSecretKey, setSupabaseSecretKey, true)}
            <label className="form-field"><span>Supabase Management API token · one-time schema setup</span><input type="password" autoComplete="new-password" value={supabaseManagementToken} onChange={(event) => setSupabaseManagementToken(event.target.value)} placeholder="sbp_… (migrations read + write)" /><small>Required only when this firm’s project does not already have CounselDesk schema v3. Create a project-scoped token with <code>database_migrations_read</code> and <code>database_migrations_write</code> permissions in <a href="https://supabase.com/dashboard/account/tokens" target="_blank" rel="noopener noreferrer">Supabase Access Tokens</a>. Paste it here; do not put it in the project secret-key field. It is discarded after the request.</small></label>
          </section>
          <div className="eyebrow form-step-label">STEP 2 · FIRM PROFILE</div>

          <label className="form-field"><span>Firm name</span><input required maxLength={160} value={name} onChange={(event) => changeName(event.target.value)} placeholder="e.g. Northstar Legal Group" /></label>
          <label className="form-field"><span>Firm slug</span><input required value={slug} onChange={(event) => setSlug(event.target.value)} pattern="[a-z0-9]+(?:-[a-z0-9]+)*" placeholder="northstar-legal-group" /></label>
          <label className="form-field"><span>Firm time zone (IANA)</span><input required value={timezone} onChange={(event) => setTimezone(event.target.value.trim())} placeholder="America/New_York" /><small>Choose the firm's local IANA time zone. New firms default to Eastern Time; change it to match the firm's office.</small></label>
          <label className="form-field"><span>Phone greeting</span><textarea required className="textarea" value={greeting} onChange={(event) => setGreeting(event.target.value)} /></label>
          <label className="form-field"><span>Practice areas</span><input value={practiceAreas} onChange={(event) => setPracticeAreas(event.target.value)} placeholder="Commercial litigation, family law, estate planning" /><small>Separate multiple practice areas with commas.</small></label>
          <label className="form-field"><span>Jurisdictions served</span><input value={jurisdictions} onChange={(event) => setJurisdictions(event.target.value)} placeholder="New York, New Jersey, US federal courts" /><small>Only list jurisdictions where the firm is authorized to practise.</small></label>
          <label className="form-field"><span>Firm-approved intake guidance</span><textarea required className="textarea" value={knowledgeBase} onChange={(event) => setKnowledgeBase(event.target.value)} placeholder="Practice areas, jurisdictions, conflict-check steps, consultation policies and office details" /></label>
          <div className="field-label">Consultation hours <span>Set the weekly schedule the assistant can use when offering consultations. Times use the firm's time zone above.</span></div>
          <WorkingHoursEditor value={workingHours} onChange={setWorkingHours} />
          <div className="privacy-note legal-intake-note"><Scale size={16} /><span>This is an intake and scheduling assistant, not a lawyer. It must not provide legal advice or promise representation. Do not share confidential matter details until the firm confirms its conflict check and engagement process.</span></div>
          <div className="eyebrow">VOICE PROVIDERS</div>
          <div className="privacy-note"><ShieldCheck size={16} /><span>Gemini always handles conversation reasoning. Cartesia mode uses Cartesia Ink for speech recognition and Cartesia Sonic for speech output. Gemini mode uses Gemini for both recognition and output. No Deepgram key is required.</span></div>
          <label className="form-field"><span>Voice provider</span><select value={voiceOutputMode} onChange={(event) => setVoiceOutputMode(event.target.value as 'native' | 'cartesia')}><option value="cartesia">Cartesia Ink + Sonic</option><option value="native">Gemini speech recognition + speech output (recommended)</option></select></label>
          {secretField('Gemini API key (conversation reasoning)', geminiApiKey, setGeminiApiKey)}
          {secretField('Cartesia API key', cartesiaApiKey, setCartesiaApiKey)}
          <label className="form-field"><span>Cartesia voice ID</span><input value={cartesiaVoiceId} onChange={(event) => setCartesiaVoiceId(event.target.value)} placeholder="Required for Cartesia mode unless a server default is configured" /></label>
          <div className="privacy-note"><ShieldCheck size={16} /><span>Gemini is always required. When Cartesia mode is selected, supply a Cartesia API key and voice ID or configure protected server defaults. Cal.com remains optional.</span></div>
          <div className="eyebrow">OPTIONAL CONSULTATION CALENDAR</div>
          {secretField('Cal.com API key', calcomApiKey, setCalcomApiKey)}
          <label className="form-field"><span>Numeric Cal.com event type ID</span><input inputMode="numeric" value={calcomEventTypeId} onChange={(event) => setCalcomEventTypeId(event.target.value)} placeholder="Use this OR the slug fields below" /></label>
          <label className="form-field"><span>Cal.com event slug</span><input value={calcomEventTypeSlug} onChange={(event) => setCalcomEventTypeSlug(event.target.value)} /></label>
          <label className="form-field"><span>Cal.com username</span><input value={calcomUsername} onChange={(event) => setCalcomUsername(event.target.value)} /></label>
          <label className="form-field"><span>Cal.com team slug</span><input value={calcomTeamSlug} onChange={(event) => setCalcomTeamSlug(event.target.value)} /></label>
          <div className="modal-actions">
            <button type="button" className="button ghost" onClick={requestClose} disabled={saving}>Cancel</button>
            <button type="submit" className="button primary" disabled={saving}>{saving && <span className="button-spinner" aria-hidden="true" />}{saving ? 'Creating firm…' : 'Create receptionist'}</button>
          </div>
          {saving && <div className="login-progress" role="status" aria-live="polite">Verifying the firm's database and saving encrypted configuration.</div>}
        </form>
      </> : <>
        <div className="privacy-note"><Activity size={16} /><span>{buildStatus}</span></div>
        <div className="readiness-list">
          <div className="readiness-row"><span className="provider-name">Firm record</span><span className="readiness-state ok"><i />Saved · {createdTenant.name}</span></div>
          <div className="readiness-row"><span className="provider-name">Voice agent</span><span className="readiness-state"><i />Configured · shared Vercel runtime</span></div>
        </div>
        {buildState === 'live' && <div className="alert">Firm configuration is saved. Test the voice agent from its workspace to verify its provider credentials and runtime session.</div>}
        <div className="modal-actions">
          <button type="button" className="button primary" onClick={onOpenFirm}>Open firm workspace</button>
        </div>
      </>}
    </section>
  </div>;
}
