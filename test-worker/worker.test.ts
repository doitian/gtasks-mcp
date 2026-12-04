/// <reference types="@cloudflare/vitest-plugin/types" />
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { SELF, env } from "cloudflare:test";
import { parseDue } from "../src/tasks";

const ORIGIN = "https://tasks.example.com";
const REDIRECT_URI = "http://127.0.0.1:9999/callback";
const ALLOWED_EMAIL = "me@example.com";
const VERIFIER = "test-verifier-0123456789-0123456789-0123456789";

const realFetch = globalThis.fetch.bind(globalThis);

let googleEmail = ALLOWED_EMAIL;
let googleVerified = true;
let tokenMode: "ok" | "invalid_grant" | "outage" | "no_refresh" = "ok";
let revokeCalls = 0;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

beforeAll(() => {
  globalThis.fetch = (function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
    if (this !== undefined && this !== globalThis) {
      throw new Error("Illegal invocation: function called with incorrect `this` reference.");
    }
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === "https://oauth2.googleapis.com") {
      if (url.pathname === "/revoke") {
        revokeCalls++;
        return json({});
      }
      if (tokenMode === "invalid_grant") return json({ error: "invalid_grant" }, 400);
      if (tokenMode === "outage") return json({ error: "server_error" }, 500);
      if (tokenMode === "no_refresh") return json({ access_token: "google-access", expires_in: 3600 });
      return json({ access_token: "google-access", refresh_token: "google-refresh", expires_in: 3600 });
    }
    if (url.origin === "https://openidconnect.googleapis.com") {
      return json({ email: googleEmail, email_verified: googleVerified });
    }
    if (url.origin === "https://tasks.googleapis.com") {
      if (url.pathname.includes("/users/@me/lists")) {
        return json({ items: [{ id: "list-1", title: "Work" }] });
      }
      return json({ items: [{ id: "task-1", title: "Task One" }] });
    }
    return realFetch(input, init);
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

beforeEach(() => {
  googleEmail = ALLOWED_EMAIL;
  googleVerified = true;
  tokenMode = "ok";
  revokeCalls = 0;
});

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function challenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

function cookieHeader(response: Response, existing = ""): string {
  const jar = new Map<string, string>();
  for (const part of existing.split("; ").filter(Boolean)) {
    const [name, ...rest] = part.split("=");
    if (name) jar.set(name, rest.join("="));
  }
  for (const cookie of response.headers.getSetCookie()) {
    const [pair] = cookie.split(";");
    const [name, ...rest] = pair.split("=");
    if (!name) continue;
    if (/Max-Age=0/i.test(cookie)) jar.delete(name);
    else jar.set(name, rest.join("="));
  }
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

function sseResult(text: string, id: number): Record<string, any> {
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter(line => line.startsWith("data:"))
      .map(line => line.slice(5).trimStart())
      .join("\n");
    if (!data) continue;
    const message = JSON.parse(data);
    if (message.id === id) return message;
  }
  throw new Error(`No JSON-RPC response ${id}: ${text}`);
}

async function register(clientName = "Vitest Client"): Promise<string> {
  const response = await SELF.fetch(`${ORIGIN}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [REDIRECT_URI],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { client_id: string }).client_id;
}

async function beginAuthorization(
  clientId: string,
  options: { verifier?: string; scope?: string; resource?: string } = {},
): Promise<{ consent: Response; handle: string; cookies: string }> {
  const url = new URL(`${ORIGIN}/authorize`);
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    state: "client-state",
    code_challenge: await challenge(options.verifier ?? VERIFIER),
    code_challenge_method: "S256",
  });
  if (options.scope !== undefined) params.set("scope", options.scope);
  if (options.resource !== undefined) params.set("resource", options.resource);
  url.search = params.toString();
  const consent = await SELF.fetch(url, { redirect: "manual" });
  expect(consent.status).toBe(200);
  const handle = (await consent.clone().text()).match(/name="handle" value="([^"]+)"/)?.[1];
  expect(handle).toBeTruthy();
  return { consent, handle: handle!, cookies: cookieHeader(consent) };
}

async function approve(
  handle: string,
  cookies: string,
): Promise<{ approval: Response; cookies: string; state: string }> {
  const approval = await SELF.fetch(`${ORIGIN}/authorize`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookies },
    body: new URLSearchParams({ handle, decision: "approve" }).toString(),
    redirect: "manual",
  });
  expect(approval.status).toBe(302);
  const googleRedirect = approval.headers.get("Location");
  expect(googleRedirect).toContain("https://accounts.google.com/");
  const googleUrl = new URL(googleRedirect!);
  expect(googleUrl.searchParams.get("access_type")).toBe("offline");
  expect(googleUrl.searchParams.get("prompt")).toBe("consent");
  expect(googleUrl.searchParams.get("code_challenge_method")).toBe("S256");
  const state = googleUrl.searchParams.get("state");
  expect(state).toBeTruthy();
  return { approval, cookies: cookieHeader(approval, cookies), state: state! };
}

function callbackUrl(state: string): string {
  return `${ORIGIN}/callback?state=${state}&code=google-code`;
}

async function exchangeCode(
  clientId: string,
  code: string,
  options: { verifier?: string; resource?: string } = {},
): Promise<Response> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT_URI,
    client_id: clientId,
    code_verifier: options.verifier ?? VERIFIER,
  });
  if (options.resource !== undefined) body.set("resource", options.resource);
  return SELF.fetch(`${ORIGIN}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
}

async function mcpCall(
  accessToken: string,
  id: number,
  method: string,
  params: Record<string, unknown> = {},
  path = "/mcp",
): Promise<Record<string, any>> {
  const response = await SELF.fetch(`${ORIGIN}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  expect(response.status).toBe(200);
  return sseResult(await response.text(), id);
}

async function authorizeToTokens(): Promise<{ clientId: string; accessToken: string; refreshToken: string }> {
  const clientId = await register();
  const { handle, cookies } = await beginAuthorization(clientId);
  const approved = await approve(handle, cookies);
  const callback = await SELF.fetch(callbackUrl(approved.state), {
    headers: { Cookie: approved.cookies },
    redirect: "manual",
  });
  expect(callback.status).toBe(302);
  const code = new URL(callback.headers.get("Location")!).searchParams.get("code");
  expect(code).toBeTruthy();
  const tokenResponse = await exchangeCode(clientId, code!);
  expect(tokenResponse.status).toBe(200);
  const tokens = (await tokenResponse.json()) as { access_token: string; refresh_token: string };
  return { clientId, accessToken: tokens.access_token, refreshToken: tokens.refresh_token };
}

test("resolves due dates with IANA time zones in workerd", () => {
  const now = new Date("2026-01-01T20:00:00Z");
  expect(parseDue("today", "UTC", now)).toBe("2026-01-01T00:00:00.000Z");
  expect(parseDue("today", "Asia/Shanghai", now)).toBe("2026-01-02T00:00:00.000Z");
});

describe("Worker OAuth and MCP integration", () => {
  test("runs registration, consent, callback, token exchange, and MCP tools", async () => {
    const clientId = await register();
    const { consent, handle, cookies } = await beginAuthorization(clientId);
    expect(consent.headers.get("X-Frame-Options")).toBe("DENY");
    expect(consent.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");

    const approved = await approve(handle, cookies);
    const callback = await SELF.fetch(callbackUrl(approved.state), {
      headers: { Cookie: approved.cookies },
      redirect: "manual",
    });
    expect(callback.status).toBe(302);
    const clientRedirect = new URL(callback.headers.get("Location")!);
    expect(clientRedirect.searchParams.get("state")).toBe("client-state");
    const code = clientRedirect.searchParams.get("code");
    expect(code).toBeTruthy();

    const tokenResponse = await exchangeCode(clientId, code!);
    expect(tokenResponse.status).toBe(200);
    const tokens = (await tokenResponse.json()) as { access_token: string; refresh_token: string };
    expect(tokens.access_token).toBeTruthy();
    expect(tokens.refresh_token).toBeTruthy();

    const initialized = await mcpCall(tokens.access_token, 1, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "vitest", version: "1.0.0" },
    });
    expect(initialized.result.serverInfo.name).toBe("gtasks");

    const listed = await mcpCall(tokens.access_token, 2, "tools/call", {
      name: "gtasks_lists",
      arguments: {},
    });
    expect(listed.result.structuredContent).toEqual({ lists: [{ id: "list-1", name: "Work" }] });
    expect(JSON.parse(listed.result.content[0].text)).toEqual([{ id: "list-1", name: "Work" }]);
  });

  test("escapes the dynamic client name on the consent page", async () => {
    const clientId = await register(`<script>alert("x")</script>`);
    const { consent } = await beginAuthorization(clientId);
    const html = await consent.text();
    expect(html).not.toContain(`<script>alert`);
    expect(html).toContain("&lt;script&gt;");
  });

  test("rejects a callback without the browser cookie, a foreign cookie, and a replay", async () => {
    const clientId = await register();
    const { handle, cookies: consentCookies } = await beginAuthorization(clientId);
    const approved = await approve(handle, consentCookies);

    const noCookie = await SELF.fetch(callbackUrl(approved.state), { redirect: "manual" });
    expect(noCookie.status).toBe(400);

    const consentOnly = await SELF.fetch(callbackUrl(approved.state), {
      headers: { Cookie: consentCookies },
      redirect: "manual",
    });
    expect(consentOnly.status).toBe(400);

    const success = await SELF.fetch(callbackUrl(approved.state), {
      headers: { Cookie: approved.cookies },
      redirect: "manual",
    });
    expect(success.status).toBe(302);

    const replay = await SELF.fetch(callbackUrl(approved.state), {
      headers: { Cookie: approved.cookies },
      redirect: "manual",
    });
    expect(replay.status).toBe(400);
  });

  test("denies an account outside ALLOWED_EMAILS and revokes its Google token", async () => {
    googleEmail = "other@example.com";
    const clientId = await register();
    const { handle, cookies } = await beginAuthorization(clientId);
    const approved = await approve(handle, cookies);
    const callback = await SELF.fetch(callbackUrl(approved.state), {
      headers: { Cookie: approved.cookies },
      redirect: "manual",
    });
    expect(callback.status).toBe(302);
    const location = new URL(callback.headers.get("Location")!);
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("code")).toBeNull();
    expect(revokeCalls).toBe(1);
  });

  test("advertises CIMD and rejects an unsupported scope", async () => {
    const metadata = await SELF.fetch(`${ORIGIN}/.well-known/oauth-authorization-server`);
    expect(((await metadata.json()) as { client_id_metadata_document_supported?: boolean })
      .client_id_metadata_document_supported).toBe(true);

    const clientId = await register();
    const url = new URL(`${ORIGIN}/authorize`);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      state: "client-state",
      scope: "other",
      code_challenge: await challenge(VERIFIER),
      code_challenge_method: "S256",
    }).toString();
    const response = await SELF.fetch(url, { redirect: "manual" });
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get("Location")!).searchParams.get("error")).toBe("invalid_scope");
  });

  test("accepts /mcp/ and a trailing-slash resource parameter", async () => {
    const unauthenticated = await SELF.fetch(`${ORIGIN}/mcp/`, { method: "POST" });
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("WWW-Authenticate")).toContain(
      `${ORIGIN}/.well-known/oauth-protected-resource/mcp`,
    );

    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/",
      "/.well-known/oauth-protected-resource/mcp/",
    ]) {
      const metadata = await SELF.fetch(`${ORIGIN}${path}`);
      expect(metadata.status).toBe(200);
      expect(((await metadata.json()) as { resource: string }).resource).toBe(`${ORIGIN}/mcp`);
    }

    const clientId = await register();
    const { handle, cookies } = await beginAuthorization(clientId, {
      resource: `${ORIGIN}/mcp/`,
    });
    const approved = await approve(handle, cookies);
    const callback = await SELF.fetch(callbackUrl(approved.state), {
      headers: { Cookie: approved.cookies },
      redirect: "manual",
    });
    const code = new URL(callback.headers.get("Location")!).searchParams.get("code");
    const tokenResponse = await exchangeCode(clientId, code!, { resource: `${ORIGIN}/mcp/` });
    expect(tokenResponse.status).toBe(200);
    const tokens = (await tokenResponse.json()) as { access_token: string };
    const listed = await mcpCall(
      tokens.access_token,
      1,
      "tools/call",
      { name: "gtasks_lists", arguments: {} },
      "/mcp/",
    );
    expect(listed.result.structuredContent).toEqual({ lists: [{ id: "list-1", name: "Work" }] });
  });

  test("defaults a missing or empty scope to gtasks", async () => {
    for (const scope of [undefined, ""]) {
      const clientId = await register();
      const { handle, cookies } = await beginAuthorization(clientId, { scope });
      const approved = await approve(handle, cookies);
      const callback = await SELF.fetch(callbackUrl(approved.state), {
        headers: { Cookie: approved.cookies },
        redirect: "manual",
      });
      expect(callback.status).toBe(302);
      const code = new URL(callback.headers.get("Location")!).searchParams.get("code");
      const tokenResponse = await exchangeCode(clientId, code!);
      expect(tokenResponse.status).toBe(200);
      const tokens = (await tokenResponse.json()) as { access_token: string };
      const listed = await mcpCall(tokens.access_token, 1, "tools/call", {
        name: "gtasks_lists",
        arguments: {},
      });
      expect(listed.result.structuredContent).toEqual({ lists: [{ id: "list-1", name: "Work" }] });
    }
  });

  test("fails clearly when Google returns no refresh token", async () => {
    tokenMode = "no_refresh";
    const clientId = await register();
    const { handle, cookies } = await beginAuthorization(clientId);
    const approved = await approve(handle, cookies);
    const callback = await SELF.fetch(callbackUrl(approved.state), {
      headers: { Cookie: approved.cookies },
      redirect: "manual",
    });
    expect(callback.status).toBe(302);
    const location = new URL(callback.headers.get("Location")!);
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("error_description")).toContain("refresh token");
  });

  test("blocks existing sessions when the account leaves ALLOWED_EMAILS", async () => {
    const { accessToken } = await authorizeToTokens();
    const request = () =>
      SELF.fetch(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });

    expect((await request()).status).toBe(200);

    const workerEnv = env as unknown as { ALLOWED_EMAILS?: string };
    const original = workerEnv.ALLOWED_EMAILS;
    workerEnv.ALLOWED_EMAILS = "other@example.com";
    try {
      const blocked = await request();
      expect(blocked.status).toBe(403);
      expect(await blocked.json()).toEqual({
        error: "forbidden",
        error_description: "This account is no longer allowed.",
      });
    } finally {
      workerEnv.ALLOWED_EMAILS = original;
    }

    expect((await request()).status).toBe(200);
  });

  test("rejects an unverified Google email", async () => {
    googleVerified = false;
    const clientId = await register();
    const { handle, cookies } = await beginAuthorization(clientId);
    const approved = await approve(handle, cookies);
    const callback = await SELF.fetch(callbackUrl(approved.state), {
      headers: { Cookie: approved.cookies },
      redirect: "manual",
    });
    expect(callback.status).toBe(302);
    expect(new URL(callback.headers.get("Location")!).searchParams.get("error")).toBe("access_denied");
  });

  test("maps Google refresh outages to 503 and invalid_grant to a revoked grant", async () => {
    const { clientId, refreshToken } = await authorizeToTokens();
    const refresh = () =>
      SELF.fetch(`${ORIGIN}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: clientId,
        }).toString(),
      });

    tokenMode = "outage";
    const outage = await refresh();
    expect(outage.status).toBe(503);
    expect(((await outage.json()) as { error: string }).error).toBe("temporarily_unavailable");

    tokenMode = "invalid_grant";
    const revoked = await refresh();
    expect(revoked.status).toBe(400);
    expect(((await revoked.json()) as { error: string }).error).toBe("invalid_grant");

    tokenMode = "ok";
    const afterRevocation = await refresh();
    expect(afterRevocation.status).toBe(400);
    expect(((await afterRevocation.json()) as { error: string }).error).toBe("invalid_grant");
  });
});