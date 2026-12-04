import { GrantType, OAuthError, OAuthProvider, insufficientScope } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { canonicalizeRequest } from "./canonical";
import { isEmailAllowed } from "./allowlist";
import type { AuthProps, AuthedContext, Env } from "./env";
import {
  GoogleAuthError,
  GoogleTasks,
  refreshGoogleAccessToken,
} from "./google";
import { escapeHtml, page } from "./html";
import { createGtasksServer } from "./mcp";
import { handleAuthorizeGet, handleAuthorizePost, handleCallback } from "./oauth";
import { resolveTimeZone } from "./tasks";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function methodNotAllowed(allowed: string): Response {
  return new Response("Method not allowed", { status: 405, headers: { Allow: allowed } });
}

function landingPage(origin: string): Response {
  return new Response(
    page(
      "Google Tasks MCP",
      `<h1>Google Tasks MCP</h1>
<p>An OAuth-protected MCP server for Google Tasks, with the same commands as the <code>gtasks</code> CLI.</p>
<div class="card">
  <p>MCP endpoint<br><code>${escapeHtml(origin)}/mcp</code></p>
  <p class="muted">Add this URL to an MCP client. The client discovers OAuth and asks you to allow access before signing in with Google.</p>
</div>`,
    ),
    { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  );
}

const defaultHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      return landingPage(url.origin);
    }
    if (url.pathname === "/healthz") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      return json({ ok: true });
    }
    if (url.pathname === "/authorize") {
      if (request.method === "GET") return handleAuthorizeGet(request, env, env.OAUTH_PROVIDER);
      if (request.method === "POST") return handleAuthorizePost(request, env, env.OAUTH_PROVIDER);
      return methodNotAllowed("GET, POST");
    }
    if (url.pathname === "/callback") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      return handleCallback(request, env, env.OAUTH_PROVIDER);
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

const apiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const authed = ctx as AuthedContext;
    const props = authed.props;
    if (!props?.email || !props.refreshToken || !authed.auth) {
      return json({ error: "unauthorized" }, 401);
    }
    if (!authed.auth.scope.includes("gtasks")) {
      return insufficientScope(authed.auth, ["gtasks"], "Google Tasks access is required.");
    }
    if (!isEmailAllowed(env.ALLOWED_EMAILS, props.email)) {
      console.warn("Denied MCP request for account:", props.email);
      return json({ error: "forbidden", error_description: "This account is no longer allowed." }, 403);
    }

    const timeZone = resolveTimeZone(env.TASKS_TIMEZONE);
    if (env.TASKS_TIMEZONE?.trim() && timeZone !== env.TASKS_TIMEZONE.trim()) {
      console.warn("Invalid TASKS_TIMEZONE; using UTC.");
    }
    const api = new GoogleTasks({
      clientId: env.GOOGLE_CLIENT_ID,
      clientSecret: env.GOOGLE_CLIENT_SECRET,
      refreshToken: props.refreshToken,
    });
    const handler = createMcpHandler(() => createGtasksServer(api, { timeZone }));
    return handler.fetch(request);
  },
} satisfies ExportedHandler<Env>;

const providers = new Map<string, OAuthProvider<Env>>();

function providerFor(request: Request, env: Env): OAuthProvider<Env> {
  const origin = new URL(request.url).origin;
  const existing = providers.get(origin);
  if (existing) return existing;
  const provider = new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler,
    defaultHandler,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/register",
    clientIdMetadataDocumentEnabled: true,
    resourceMetadata: {
      resource: `${origin}/mcp`,
      resource_name: "Google Tasks MCP",
    },
    scopesSupported: ["gtasks"],
    requiredScopes: ["gtasks"],
    accessTokenTTL: 60 * 60,
    refreshTokenIdleTTL: 90 * 24 * 60 * 60,
    tokenExchangeCallback: async ({ grantType, props, env: workerEnv }) => {
      if (grantType !== GrantType.REFRESH_TOKEN) return;
      const authProps = props as AuthProps | undefined;
      if (!authProps?.refreshToken) {
        throw new OAuthError("invalid_grant", { description: "The Google grant is missing. Authorize again." });
      }
      try {
        await refreshGoogleAccessToken({
          clientId: workerEnv.GOOGLE_CLIENT_ID,
          clientSecret: workerEnv.GOOGLE_CLIENT_SECRET,
          refreshToken: authProps.refreshToken,
        });
      } catch (error) {
        if (error instanceof GoogleAuthError && error.code === "invalid_grant") {
          throw new OAuthError("invalid_grant", {
            description: "Google access was revoked. Authorize again.",
          });
        }
        throw new OAuthError("temporarily_unavailable", {
          description: "Google is temporarily unavailable.",
          statusCode: 503,
        });
      }
    },
    onError: ({ code, status, internal }) => {
      console.error("OAuth error:", code, status, internal.category, internal.reason);
    },
  });
  providers.set(origin, provider);
  return provider;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const canonical = await canonicalizeRequest(request);
    return providerFor(canonical, env).fetch(canonical, env, ctx);
  },
} satisfies ExportedHandler<Env>;