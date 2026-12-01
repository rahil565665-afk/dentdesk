interface Env {
  ASSETS: Fetcher;
  API_ORIGIN: string;
}

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status, headers: { "cache-control": "no-store" } });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const incoming = new URL(request.url);
    if (!incoming.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    let origin: URL;
    try {
      origin = new URL(env.API_ORIGIN);
      if (origin.protocol !== "https:" || origin.hostname.endsWith(".workers.dev")) {
        return jsonError("The dashboard API origin is not configured correctly.", 503);
      }
    } catch {
      return jsonError("Set API_ORIGIN to the deployed Render dashboard URL.", 503);
    }
    const target = new URL(incoming.pathname + incoming.search, origin);
    const headers = new Headers(request.headers);
    headers.set("x-forwarded-host", incoming.host);
    headers.set("x-forwarded-proto", incoming.protocol.slice(0, -1));
    headers.delete("host");
    headers.delete("content-length");
    try {
      const response = await fetch(new Request(target, {
        method: request.method,
        headers,
        body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
        redirect: "manual",
      }));
      const outputHeaders = new Headers(response.headers);
      outputHeaders.set("cache-control", "no-store");
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers: outputHeaders });
    } catch {
      return jsonError("The dashboard backend is temporarily unavailable.", 502);
    }
  },
};
