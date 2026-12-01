import { DurableObject } from "cloudflare:workers";

interface Env {
  ASSETS: Fetcher;
  DASHBOARD: DurableObjectNamespace<DashboardContainer>;
  AGENTS: DurableObjectNamespace<AgentContainer>;
  SUPABASE_URL?: string;
  SUPABASE_SECRET_KEY?: string;
  DASHBOARD_ADMIN_PASSCODE?: string;
  DASHBOARD_SESSION_SECRET?: string;
  DEEPGRAM_API_KEY?: string;
  GEMINI_API_KEY?: string;
  CARTESIA_API_KEY?: string;
  CARTESIA_VOICE_ID?: string;
  CALCOM_API_KEY?: string;
  CALCOM_EVENT_TYPE_ID?: string;
  CALCOM_EVENT_TYPE_SLUG?: string;
  CALCOM_USERNAME?: string;
  CALCOM_TEAM_SLUG?: string;
  APP_PUBLIC_URL?: string;
}

const DASHBOARD_PORT = 3001;
const AGENT_PORT = 10000;
const CONTAINER_IDLE_MS = 10 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const encoder = new TextEncoder();

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function forwardToContainer(request: Request, port: number): Request {
  const url = new URL(request.url);
  url.protocol = "http:";
  url.host = "container";
  const headers = new Headers(request.headers);
  headers.delete("host");
  const forwarded = new Request(url, request);
  for (const [key, value] of headers) forwarded.headers.set(key, value);
  forwarded.headers.delete("host");
  return forwarded;
}

async function waitForPort(container: any, portNumber: number, path: string): Promise<void> {
  const port = container.getTcpPort(portNumber);
  let lastError: unknown;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const response = await port.fetch(`http://container${path}`, { signal: AbortSignal.timeout(1500) });
      await response.body?.cancel();
      if (response.ok) return;
      lastError = new Error(`Health check returned ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await wait(250);
  }
  throw new Error(`Container did not become ready on port ${portNumber}`, { cause: lastError });
}

export class DashboardContainer extends DurableObject<Env> {
  private starting?: Promise<void>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (ctx.container.running) {
      void ctx.blockConcurrencyWhile(() => ctx.container.setInactivityTimeout(CONTAINER_IDLE_MS));
    }
  }

  private async startAndWait(): Promise<void> {
    const container = this.ctx.container;
    if (!container.running) {
      container.start({
        image: container.images.base,
        instance: "basic",
        enableInternet: true,
        env: {
          NODE_ENV: "production",
          PORT: String(DASHBOARD_PORT),
          DASHBOARD_ADMIN_PASSCODE: this.env.DASHBOARD_ADMIN_PASSCODE ?? "",
          DASHBOARD_SESSION_SECRET: this.env.DASHBOARD_SESSION_SECRET ?? "",
          SUPABASE_URL: this.env.SUPABASE_URL ?? "",
          SUPABASE_SECRET_KEY: this.env.SUPABASE_SECRET_KEY ?? "",
          APP_PUBLIC_URL: this.env.APP_PUBLIC_URL ?? "",
          GEMINI_API_KEY: this.env.GEMINI_API_KEY ?? "",
          CARTESIA_API_KEY: this.env.CARTESIA_API_KEY ?? "",
          CARTESIA_VOICE_ID: this.env.CARTESIA_VOICE_ID ?? "",
          CALCOM_API_KEY: this.env.CALCOM_API_KEY ?? "",
          CALCOM_EVENT_TYPE_ID: this.env.CALCOM_EVENT_TYPE_ID ?? "",
          CALCOM_EVENT_TYPE_SLUG: this.env.CALCOM_EVENT_TYPE_SLUG ?? "",
          CALCOM_USERNAME: this.env.CALCOM_USERNAME ?? "",
          CALCOM_TEAM_SLUG: this.env.CALCOM_TEAM_SLUG ?? "",
        },
      });
    }
    await container.setInactivityTimeout(CONTAINER_IDLE_MS);
    await waitForPort(container, DASHBOARD_PORT, "/api/health");
  }

  async fetch(request: Request): Promise<Response> {
    this.starting ??= this.startAndWait().finally(() => { this.starting = undefined; });
    await this.starting;
    return this.ctx.container.getTcpPort(DASHBOARD_PORT).fetch(forwardToContainer(request, DASHBOARD_PORT));
  }
}

export class AgentContainer extends DurableObject<Env> {
  private starting?: Promise<void>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (ctx.container.running) {
      void ctx.blockConcurrencyWhile(() => ctx.container.setInactivityTimeout(CONTAINER_IDLE_MS));
    }
  }

  private async runtimeEnvironment(): Promise<Record<string, string> | null> {
    return await this.ctx.storage.get<Record<string, string>>("runtime-environment") ?? null;
  }

  private async configure(request: Request): Promise<Response> {
    let incoming: unknown;
    try { incoming = await request.json(); } catch { return Response.json({ error: "Invalid agent configuration." }, { status: 400 }); }
    if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) return Response.json({ error: "Invalid agent configuration." }, { status: 400 });
    const allowed = new Set(["TENANT_ID", "GEMINI_API_KEY", "DEEPGRAM_API_KEY", "CARTESIA_API_KEY", "CALCOM_API_KEY", "VOICE_TOKEN_SIGNING_SECRET", "DASHBOARD_ORIGIN", "TWILIO_ENABLED"]);
    const values = Object.fromEntries(Object.entries(incoming).filter(([key, value]) => allowed.has(key) && typeof value === "string" && value.length <= 16000)) as Record<string, string>;
    const existing = await this.runtimeEnvironment();
    const merged = { ...(existing ?? {}), ...values };
    if (!UUID.test(merged.TENANT_ID ?? "") || !merged.VOICE_TOKEN_SIGNING_SECRET || !merged.DASHBOARD_ORIGIN) {
      return Response.json({ error: "Required clinic identity and bridge configuration are missing." }, { status: 400 });
    }
    await this.ctx.storage.put("runtime-environment", merged);
    if (this.ctx.container.running) await this.ctx.container.destroy("Clinic voice configuration updated");
    return Response.json({ ok: true });
  }

  private async startAndWait(): Promise<void> {
    const container = this.ctx.container;
    const runtimeEnv = await this.runtimeEnvironment();
    if (!runtimeEnv || !runtimeEnv.GEMINI_API_KEY || !runtimeEnv.DEEPGRAM_API_KEY) {
      throw new Error("This clinic's Gemini or Deepgram voice credentials have not been configured.");
    }
    if (!container.running) {
      container.start({
        image: container.images.base,
        instance: "standard-1",
        enableInternet: true,
        env: runtimeEnv,
      });
    }
    await container.setInactivityTimeout(CONTAINER_IDLE_MS);
    await waitForPort(container, AGENT_PORT, "/health");
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/__internal/configure" && request.method === "POST") return this.configure(request);
    if (path === "/__internal/status" && request.method === "GET") {
      const runtimeEnv = await this.runtimeEnvironment();
      return Response.json({
        geminiConfigured: Boolean(runtimeEnv?.GEMINI_API_KEY),
        cartesiaConfigured: Boolean(runtimeEnv?.CARTESIA_API_KEY),
        calcomConfigured: Boolean(runtimeEnv?.CALCOM_API_KEY),
      });
    }
    if (path === "/__internal/restart" && request.method === "POST") {
      if (this.ctx.container.running) await this.ctx.container.destroy("Clinic voice container restart requested");
      return Response.json({ ok: true });
    }
    if (path === "/__internal/delete" && request.method === "POST") {
      if (this.ctx.container.running) await this.ctx.container.destroy("Clinic voice container removed");
      await this.ctx.storage.delete("runtime-environment");
      return Response.json({ ok: true });
    }
    this.starting ??= this.startAndWait().finally(() => { this.starting = undefined; });
    try {
      await this.starting;
    } catch {
      return Response.json({ error: "The clinic voice container is not ready. Check its Cloudflare deployment and configuration." }, { status: 503 });
    }
    return this.ctx.container.getTcpPort(AGENT_PORT).fetch(forwardToContainer(request, AGENT_PORT));
  }
}

function dashboardRequest(request: Request): Request {
  const url = new URL(request.url);
  const headers = new Headers(request.headers);
  headers.set("x-forwarded-host", url.host);
  headers.set("x-forwarded-proto", url.protocol.slice(0, -1));
  return new Request(request, { headers });
}

async function voiceSigningSecret(master: string, tenantId: string): Promise<string> {
  const raw = /^[0-9a-f]{64}$/i.test(master)
    ? new Uint8Array(master.match(/.{2}/g)!.map((part) => Number.parseInt(part, 16)))
    : encoder.encode(master);
  const key = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({
    name: "HKDF",
    hash: "SHA-256",
    salt: encoder.encode(`dentdesk-voice:${tenantId}`),
    info: encoder.encode("dentdesk-voice-session-v1"),
  }, key, 256);
  return Array.from(new Uint8Array(bits), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function configureAgent(
  env: Env,
  tenantId: string,
  origin: string,
  values: Record<string, unknown>,
  merge = false,
): Promise<boolean> {
  const deepgram = env.DEEPGRAM_API_KEY?.trim();
  const master = env.DASHBOARD_SESSION_SECRET?.trim();
  if (!deepgram || !master) return false;
  const existing: Record<string, string> = {};
  const gemini = typeof values.geminiApiKey === "string" ? values.geminiApiKey.trim() : "";
  const cartesia = typeof values.cartesiaApiKey === "string" ? values.cartesiaApiKey.trim() : "";
  const calcom = typeof values.calcomApiKey === "string" ? values.calcomApiKey.trim() : "";
  const patch = {
    TENANT_ID: tenantId,
    DEEPGRAM_API_KEY: deepgram,
    DASHBOARD_ORIGIN: origin,
    VOICE_TOKEN_SIGNING_SECRET: await voiceSigningSecret(master, tenantId),
    TWILIO_ENABLED: "false",
    ...(gemini ? { GEMINI_API_KEY: gemini } : {}),
    ...(cartesia ? { CARTESIA_API_KEY: cartesia } : {}),
    ...(calcom ? { CALCOM_API_KEY: calcom } : {}),
  };
  const response = await env.AGENTS.getByName(tenantId).fetch("https://container/__internal/configure", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(merge ? { ...existing, ...patch } : patch),
  });
  return response.ok;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/")) {
      const createInput = url.pathname === "/api/tenants" && request.method === "POST"
        ? await request.clone().json().catch(() => null) as Record<string, any> | null
        : null;
      const integrationMatch = url.pathname.match(/^\/api\/tenants\/([0-9a-f-]{36})\/integrations$/i);
      const integrationInput = integrationMatch && request.method === "PUT"
        ? await request.clone().json().catch(() => null) as Record<string, any> | null
        : null;
      const lifecycleMatch = url.pathname.match(/^\/api\/tenants\/([0-9a-f-]{36})\/(redeploy|agent)$/i);
      const integrationsMatch = url.pathname.match(/^\/api\/tenants\/([0-9a-f-]{36})\/integrations$/i);
      if ((createInput || (integrationMatch && request.method === "PUT")) && (!env.DEEPGRAM_API_KEY?.trim() || !env.DASHBOARD_SESSION_SECRET?.trim())) {
        return Response.json({ error: "Configure DEEPGRAM_API_KEY and DASHBOARD_SESSION_SECRET as Cloudflare Worker secrets before provisioning clinic voice containers." }, { status: 503 });
      }
      const response = await env.DASHBOARD.getByName("dashboard").fetch(dashboardRequest(request));

      if (response.ok && response.status === 201 && createInput) {
        const payload = await response.clone().json().catch(() => null) as { tenant?: { id?: string } } | null;
        const tenantId = payload?.tenant?.id;
        if (typeof tenantId === "string" && UUID.test(tenantId)) {
          const origin = request.headers.get("origin") || url.origin;
          const configured = await configureAgent(env, tenantId, origin, createInput.integrations ?? {});
          const headers = new Headers(response.headers);
          headers.set("X-DentDesk-Agent-Provisioning", configured ? "configured" : "missing-cloudflare-secrets");
          return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
        }
      }

      if (response.ok && integrationMatch && integrationInput) {
        const tenantId = integrationMatch[1]!;
        const origin = request.headers.get("origin") || url.origin;
        await configureAgent(env, tenantId, origin, integrationInput, true);
      }

      if (response.ok && integrationsMatch && request.method === "GET") {
        const tenantId = integrationsMatch[1]!;
        const statusResponse = await env.AGENTS.getByName(tenantId).fetch("https://container/__internal/status");
        const runtimeStatus = await statusResponse.json().catch(() => ({})) as Record<string, boolean>;
        const payload = await response.clone().json().catch(() => null) as { integrations?: Record<string, { configured?: boolean }> } | null;
        if (payload?.integrations) {
          payload.integrations.gemini = { ...payload.integrations.gemini, configured: Boolean(runtimeStatus.geminiConfigured) };
          payload.integrations.cartesia = { ...payload.integrations.cartesia, configured: Boolean(runtimeStatus.cartesiaConfigured) && Boolean(payload.integrations.cartesia?.configured) };
          payload.integrations.calcom = { ...payload.integrations.calcom, configured: Boolean(runtimeStatus.calcomConfigured) && Boolean(payload.integrations.calcom?.configured) };
          const headers = new Headers(response.headers);
          headers.delete("content-length");
          return Response.json(payload, { status: response.status, headers });
        }
      }

      if (response.ok && lifecycleMatch) {
        const tenantId = lifecycleMatch[1]!;
        const action = lifecycleMatch[2]!;
        const path = action === "redeploy" ? "/__internal/restart" : "/__internal/delete";
        await env.AGENTS.getByName(tenantId).fetch(`https://container${path}`, { method: "POST" });
      }
      return response;
    }

    if (url.pathname.startsWith("/agent/")) {
      const [, , tenantId, ...segments] = url.pathname.split("/");
      if (!tenantId || !UUID.test(tenantId)) return new Response("Not found", { status: 404 });
      const tail = segments.length ? `/${segments.join("/")}` : "/";
      if (tail.startsWith("/__internal")) return new Response("Not found", { status: 404 });
      const target = new URL(request.url);
      target.pathname = tail;
      const headers = new Headers(request.headers);
      headers.set("x-forwarded-host", url.host);
      headers.set("x-forwarded-proto", url.protocol.slice(0, -1));
      const forwarded = new Request(target, request);
      for (const [key, value] of headers) forwarded.headers.set(key, value);
      return env.AGENTS.getByName(tenantId).fetch(forwarded);
    }

    return env.ASSETS.fetch(request);
  },
};
