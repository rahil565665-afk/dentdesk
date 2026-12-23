export interface Env {
  DB: D1Database;
  SERVICE_TOKEN: string;
}

type Json = Record<string, unknown>;
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" },
});
const uuid = () => crypto.randomUUID();
const validId = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const text = (value: unknown, max: number) => typeof value === "string" && value.trim().length > 0 && value.length <= max ? value.trim() : null;

async function authorized(request: Request, secret: string): Promise<boolean> {
  const supplied = request.headers.get("authorization") ?? "";
  const expected = `Bearer ${secret}`;
  const a = new TextEncoder().encode(supplied);
  const b = new TextEncoder().encode(expected);
  if (a.length !== b.length || !secret) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a[i]! ^ b[i]!;
  return mismatch === 0;
}

async function body(request: Request): Promise<Json | null> {
  try {
    const value: unknown = await request.json();
    return value && typeof value === "object" && !Array.isArray(value) ? value as Json : null;
  } catch { return null; }
}

async function audit(db: D1Database, tenantId: string, eventType: string, details: Json = {}) {
  await db.prepare("INSERT INTO platform_audit_events (id, tenant_id, event_type, details) VALUES (?, ?, ?, ?)")
    .bind(uuid(), tenantId, eventType, JSON.stringify(details)).run();
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") return json({ ok: true, service: "dentdesk-control-plane" });
    if (!await authorized(request, env.SERVICE_TOKEN)) return json({ error: "Unauthorized" }, 401);
    if (request.method === "GET" && url.pathname === "/v1/tenants") {
      const result = await env.DB.prepare("SELECT * FROM tenants ORDER BY created_at DESC LIMIT 500").all();
      return json({ tenants: result.results ?? [] });
    }
    const tenantMatch = url.pathname.match(/^\/v1\/tenants\/([0-9a-f-]{36})$/i);
    if (tenantMatch) {
      const id = tenantMatch[1]!;
      if (!validId(id)) return json({ error: "Invalid tenant identifier" }, 400);
      if (request.method === "GET") {
        const tenant = await env.DB.prepare("SELECT * FROM tenants WHERE id = ?").bind(id).first();
        return tenant ? json({ tenant }) : json({ error: "Tenant not found" }, 404);
      }
      if (request.method === "PUT") {
        const input = await body(request);
        if (!input) return json({ error: "Invalid request body" }, 400);
        const slug = text(input.slug, 80), name = text(input.name, 160), businessType = text(input.businessType, 80), timezone = text(input.timezone, 80);
        if (!slug || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || !name || !businessType || !timezone) return json({ error: "Invalid tenant metadata" }, 400);
        const config = input.receptionistConfig && typeof input.receptionistConfig === "object" ? JSON.stringify(input.receptionistConfig) : "{}";
        const integrationStatus = input.integrationStatus && typeof input.integrationStatus === "object" ? JSON.stringify(input.integrationStatus) : "{}";
        const isActive = input.isActive === false ? 0 : 1;
        const serviceId = text(input.voiceServiceId, 160), serviceUrl = text(input.voiceServiceUrl, 500);
        const deployStatus = text(input.voiceDeploymentStatus, 40) ?? "not_created";
        const deployId = text(input.voiceLastDeployId, 160), deployAt = text(input.voiceLastDeployAt, 64);
        await env.DB.prepare(`INSERT INTO tenants (id,slug,name,business_type,timezone,is_active,receptionist_config,integration_status,voice_service_id,voice_service_url,voice_deployment_status,voice_last_deploy_id,voice_last_deploy_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET slug=excluded.slug,name=excluded.name,business_type=excluded.business_type,timezone=excluded.timezone,is_active=excluded.is_active,receptionist_config=excluded.receptionist_config,integration_status=excluded.integration_status,voice_service_id=excluded.voice_service_id,voice_service_url=excluded.voice_service_url,voice_deployment_status=excluded.voice_deployment_status,voice_last_deploy_id=excluded.voice_last_deploy_id,voice_last_deploy_at=excluded.voice_last_deploy_at,updated_at=CURRENT_TIMESTAMP`)
          .bind(id, slug, name, businessType, timezone, isActive, config, integrationStatus, serviceId, serviceUrl, deployStatus, deployId, deployAt).run();
        await audit(env.DB, id, "tenant.metadata.updated");
        return json({ ok: true });
      }
    }
    const membershipMatch = url.pathname.match(/^\/v1\/tenants\/([0-9a-f-]{36})\/memberships\/([0-9a-f-]{36})$/i);
    if (membershipMatch && request.method === "GET") {
      const tenantId = membershipMatch[1]!, userId = membershipMatch[2]!;
      if (!validId(tenantId) || !validId(userId)) return json({ error: "Invalid identifier" }, 400);
      const membership = await env.DB.prepare("SELECT role FROM tenant_memberships WHERE tenant_id=? AND user_id=?")
        .bind(tenantId, userId).first();
      return json({ membership: membership ?? null });
    }

    const integrationMatch = url.pathname.match(/^\/v1\/tenants\/([0-9a-f-]{36})\/integrations\/([a-z0-9_-]+)$/i);
    if (integrationMatch) {
      const tenantId = integrationMatch[1]!, provider = integrationMatch[2]!;
      if (!validId(tenantId)) return json({ error: "Invalid tenant identifier" }, 400);
      const exists = await env.DB.prepare("SELECT id FROM tenants WHERE id = ?").bind(tenantId).first();
      if (!exists) return json({ error: "Tenant not found" }, 404);
      if (request.method === "GET") {
        const integration = await env.DB.prepare("SELECT tenant_id,provider,status,ciphertext,nonce,auth_tag,key_version,masked_project_ref,schema_version,last_verified_at,updated_at FROM tenant_integrations WHERE tenant_id=? AND provider=?")
          .bind(tenantId, provider).first();
        return json({ integration: integration ?? null });
      }
      if (request.method === "PUT") {
        const input = await body(request);
        if (!input) return json({ error: "Invalid request body" }, 400);
        const ciphertext = text(input.ciphertext, 12000), nonce = text(input.nonce, 64), authTag = text(input.authTag, 64);
        const maskedRef = text(input.maskedProjectRef, 80);
        const keyVersion = Number(input.keyVersion ?? 1), schemaVersion = Number(input.schemaVersion ?? 0);
        if (!ciphertext || !nonce || !authTag || !maskedRef || !Number.isInteger(keyVersion) || keyVersion < 1 || !Number.isInteger(schemaVersion) || schemaVersion < 0) return json({ error: "Invalid encrypted integration payload" }, 400);
        await env.DB.prepare(`INSERT INTO tenant_integrations (tenant_id,provider,status,ciphertext,nonce,auth_tag,key_version,masked_project_ref,schema_version,last_verified_at)
          VALUES (?,?,'connected',?,?,?,?,?,?,CURRENT_TIMESTAMP)
          ON CONFLICT(tenant_id,provider) DO UPDATE SET status='connected',ciphertext=excluded.ciphertext,nonce=excluded.nonce,auth_tag=excluded.auth_tag,key_version=excluded.key_version,masked_project_ref=excluded.masked_project_ref,schema_version=excluded.schema_version,last_verified_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP`)
          .bind(tenantId, provider, ciphertext, nonce, authTag, keyVersion, maskedRef, schemaVersion).run();
        await audit(env.DB, tenantId, `integration.${provider}.connected`, { keyVersion, schemaVersion });
        return json({ ok: true });
      }
      if (request.method === "DELETE") {
        await env.DB.prepare("DELETE FROM tenant_integrations WHERE tenant_id=? AND provider=?").bind(tenantId, provider).run();
        await audit(env.DB, tenantId, `integration.${provider}.disconnected`);
        return json({ ok: true });
      }
    }
    return json({ error: "Not found" }, 404);
  },
};
