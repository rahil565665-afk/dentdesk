interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  API_ORIGIN?: string;
}

function backendRequest(request: Request, origin: string): Request {
  const incoming = new URL(request.url);
  const target = new URL(incoming.pathname + incoming.search, origin);
  return new Request(target, request);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const isBackendRoute =
      url.pathname === "/api" ||
      url.pathname.startsWith("/api/") ||
      url.pathname === "/ws" ||
      url.pathname.startsWith("/ws/");

    if (isBackendRoute) {
      const origin = env.API_ORIGIN?.trim();
      if (!origin) {
        return Response.json(
          { error: "The DentDesk API origin has not been configured yet." },
          { status: 503, headers: { "Cache-Control": "no-store" } },
        );
      }
      let parsed: URL;
      try {
        parsed = new URL(origin);
        if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
          throw new Error("Invalid origin");
        }
      } catch {
        return Response.json(
          { error: "The DentDesk API origin is invalid." },
          { status: 503, headers: { "Cache-Control": "no-store" } },
        );
      }
      return fetch(backendRequest(request, parsed.origin));
    }

    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
