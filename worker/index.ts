// Cloudflare entry: static SPA from Workers Assets, /api and /ws forwarded to the Node game server container.
import { DurableObject } from "cloudflare:workers";

interface Env {
  GAME: DurableObjectNamespace<GameServer>;
  ASSETS: Fetcher;
  DATABASE_URL: string;
  AUTH_SECRET: string;
  REDIS_URL?: string;
  CONTAINER_INSTANCE?: "lite" | "basic" | "standard-1" | "standard-2" | "standard-3" | "standard-4";
  DURABLE_MOVES?: string;
  PG_POOL_MAX?: string;
  FRONTEND_URL?: string;
  ALLOWED_ORIGINS?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_REDIRECT_URI?: string;
}

const PORT = 8080;
// 2 hours inactivity timeout before sleeping (live state is preserved in Redis while container is running)
const INACTIVITY_TIMEOUT_MS = 2 * 60 * 60 * 1000;
// Refresh inactivity timeout at most every 5 minutes instead of on every single request
const TIMEOUT_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const VERCEL_PREVIEW_ORIGIN = /^https:\/\/(?:gambit|chess-?and-?whatever)(?:-[a-z0-9-]+)?\.vercel\.app$/;
const DEFAULT_ALLOWED_ORIGINS =
  "https://gambit-mocha.vercel.app,https://chessandwhatever.codealisha99.workers.dev,http://localhost:5173,http://localhost:4173,http://127.0.0.1:5173,http://127.0.0.1:4173";

function getAllowedOrigin(request: Request, env: Env): string | null {
  const origin = request.headers.get("origin");
  if (!origin) return "*";
  const configured = (env.ALLOWED_ORIGINS ?? DEFAULT_ALLOWED_ORIGINS)
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  if (configured.includes(origin) || configured.includes("*") || VERCEL_PREVIEW_ORIGIN.test(origin)) {
    return origin;
  }
  return null;
}

function handleCorsPreflight(request: Request, env: Env): Response {
  const allowedOrigin = getAllowedOrigin(request, env);
  if (!allowedOrigin) {
    return new Response(null, { status: 403, headers: { Vary: "Origin" } });
  }
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": allowedOrigin,
      "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": request.headers.get("access-control-request-headers") ?? "Content-Type, Authorization",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin",
    },
  });
}

function addCorsHeaders(response: Response, request: Request, env: Env): Response {
  const allowedOrigin = getAllowedOrigin(request, env);
  if (!allowedOrigin) return response;
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", allowedOrigin);
  headers.set("Vary", "Origin");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export class GameServer extends DurableObject<Env> {
  private starting: Promise<void> | undefined;
  private monitoring: Promise<void> | undefined;
  private ready = false;
  private imageChecked = false;
  private lastTimeoutRefresh = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const container = ctx.container;
    if (container?.running) {
      // Restore the timeout and exit monitoring after a DO restart.
      void ctx.blockConcurrencyWhile(() =>
        container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS),
      );
      this.lastTimeoutRefresh = Date.now();
      this.observeExit();
    }
  }

  private async ensureReady(): Promise<void> {
    const container = this.ctx.container!;
    if (this.ready && container.running) {
      const now = Date.now();
      if (now - this.lastTimeoutRefresh > TIMEOUT_REFRESH_INTERVAL_MS) {
        this.lastTimeoutRefresh = now;
        this.ctx.waitUntil(
          container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS).catch(() => undefined),
        );
      }
      return;
    }

    // Share startup across concurrent requests, including after a failed attempt.
    this.starting ??= this.startAndWaitForPort().finally(() => {
      this.starting = undefined;
    });
    await this.starting;
  }

  private buildForwardedRequest(request: Request, bodyBuffer?: ArrayBuffer): Request {
    const url = new URL(request.url);
    url.protocol = "http:";
    url.host = "container";

    const headers = new Headers(request.headers);
    // Overwrite (never append) so clients can't spoof the IP the auth rate limiter sees.
    headers.set("x-forwarded-for", request.headers.get("cf-connecting-ip") ?? "unknown");

    const hasBody = request.method !== "GET" && request.method !== "HEAD" && (bodyBuffer !== undefined || request.body !== null);
    return new Request(url, {
      method: request.method,
      headers,
      body: hasBody ? (bodyBuffer ?? request.body) : undefined,
      redirect: "manual",
      ...(hasBody && bodyBuffer === undefined ? { duplex: "half" as const } : {}),
    });
  }

  async fetch(request: Request): Promise<Response> {
    await this.ensureReady();

    const isWs = request.headers.get("upgrade")?.toLowerCase() === "websocket";
    const hasBody = !isWs && request.method !== "GET" && request.method !== "HEAD" && request.body !== null;
    // Buffer small JSON API bodies so we can safely retry once if the container restarted mid-flight.
    const bodyBuffer = hasBody ? await request.arrayBuffer() : undefined;

    try {
      return await this.ctx.container!.getTcpPort(PORT).fetch(this.buildForwardedRequest(request, bodyBuffer));
    } catch (err) {
      // Container may have crashed or restarted between requests — recover once automatically.
      console.warn("Container fetch failed, attempting cold recovery:", err instanceof Error ? err.message : String(err));
      this.ready = false;
      this.imageChecked = false;
      await this.ensureReady();
      return this.ctx.container!.getTcpPort(PORT).fetch(this.buildForwardedRequest(request, bodyBuffer));
    }
  }

  private async startAndWaitForPort(): Promise<void> {
    const container = this.ctx.container!;
    if (container.running && !this.imageChecked) {
      const info = await container.inspect();
      if (info && info.image !== container.images.base) {
        console.log("New container image deployed, restarting container:", info.image, "->", container.images.base);
        this.ready = false;
        await container.destroy();
        // Give the runtime a brief moment to settle container.running before re-starting.
        for (let i = 0; i < 20 && container.running; i++) {
          await scheduler.wait(100);
        }
      }
      this.imageChecked = true;
    }

    if (!container.running) {
      const frontendUrl = this.env.FRONTEND_URL ?? "https://gambit-mocha.vercel.app";
      const allowedOrigins = this.env.ALLOWED_ORIGINS ?? "https://gambit-mocha.vercel.app,https://chessandwhatever.codealisha99.workers.dev,http://localhost:5173";
      container.start({
        image: container.images.base,
        instance: this.env.CONTAINER_INSTANCE ?? "basic",
        enableInternet: true,
        env: {
          NODE_ENV: "production",
          PORT: String(PORT),
          DATABASE_URL: this.env.DATABASE_URL,
          AUTH_SECRET: this.env.AUTH_SECRET,
          ...(this.env.REDIS_URL && { REDIS_URL: this.env.REDIS_URL }),
          ...(this.env.DURABLE_MOVES && { DURABLE_MOVES: this.env.DURABLE_MOVES }),
          ...(this.env.PG_POOL_MAX && { PG_POOL_MAX: this.env.PG_POOL_MAX }),
          FRONTEND_URL: frontendUrl,
          CORS_ORIGINS: allowedOrigins,
          GOOGLE_REDIRECT_URI: this.env.GOOGLE_REDIRECT_URI ?? "https://chessandwhatever.codealisha99.workers.dev/api/auth/google/callback",
          ...(this.env.GOOGLE_CLIENT_ID && { GOOGLE_CLIENT_ID: this.env.GOOGLE_CLIENT_ID }),
          ...(this.env.GOOGLE_CLIENT_SECRET && { GOOGLE_CLIENT_SECRET: this.env.GOOGLE_CLIENT_SECRET }),
        },
      });
      this.imageChecked = true;
    }
    this.observeExit();
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    this.lastTimeoutRefresh = Date.now();

    // running means startup was requested, not that the HTTP server is ready.
    // /health checks Redis + Neon Postgres; allow 5s per probe so Neon cold-wakes don't falsely abort.
    const port = container.getTcpPort(PORT);
    for (let attempt = 0; attempt < 120; attempt++) {
      try {
        const response = await port.fetch("http://container/health", {
          signal: AbortSignal.timeout(5000),
        });
        await response.body?.cancel();
        if (response.ok) {
          this.ready = true;
          return;
        }
      } catch {
        // The port may not be listening yet. Retry the readiness probe only.
      }
      await scheduler.wait(250);
    }
    throw new Error("Container did not become ready on port 8080");
  }

  private observeExit(): void {
    if (this.monitoring) return;
    this.monitoring = this.ctx
      .container!.monitor()
      .then(() => console.log("Container exited successfully"))
      .catch((error: unknown) => console.error("Container failed:", error))
      .finally(() => {
        this.monitoring = undefined;
        this.ready = false;
        this.imageChecked = false;
      });
    this.ctx.waitUntil(this.monitoring);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);

    // Serve static SPA assets if not /api/, not /ws, and not /health
    if (pathname !== "/ws" && pathname !== "/health" && !pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    // Handle CORS preflight for /api/ and /health
    if (request.method === "OPTIONS" && (pathname.startsWith("/api/") || pathname === "/health")) {
      return handleCorsPreflight(request, env);
    }

    const id = env.GAME.idFromName("main");
    try {
      const response = await env.GAME.get(id).fetch(request);
      if (pathname.startsWith("/api/") || pathname === "/health") {
        return addCorsHeaders(response, request, env);
      }
      return response;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("GameServer error:", message);
      const missingSecrets: string[] = [];
      if (!env.DATABASE_URL) missingSecrets.push("DATABASE_URL");
      if (!env.AUTH_SECRET) missingSecrets.push("AUTH_SECRET");
      const errorMsg = missingSecrets.length > 0
        ? `Missing required Cloudflare Worker secret(s): ${missingSecrets.join(", ")}.`
        : "Game server is starting up or temporarily unavailable.";
      const errorResponse = new Response(
        JSON.stringify({ ok: false, code: "GAME_SERVER_UNAVAILABLE", error: errorMsg, details: message }),
        { status: 503, headers: { "Content-Type": "application/json", "Retry-After": "2", "Cache-Control": "no-store" } }
      );
      return addCorsHeaders(errorResponse, request, env);
    }
  },
};
