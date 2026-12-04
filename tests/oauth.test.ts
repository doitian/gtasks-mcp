import { describe, expect, test } from "bun:test";
import type { AuthRequest, ConsentDescription, OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { FetchLike } from "../src/google";
import { consentPage, handleAuthorizeGet, handleAuthorizePost, handleCallback, type OAuthEnv } from "../src/oauth";

const authRequest: AuthRequest = {
  responseType: "code",
  clientId: "client-1",
  redirectUri: "http://localhost:9999/callback",
  scope: ["gtasks"],
  state: "client-state",
  codeChallenge: "client-challenge",
  codeChallengeMethod: "S256",
};

const consentDetails: ConsentDescription = {
  clientId: "client-1",
  clientName: `<script>alert("x")</script>`,
  redirectUri: "http://localhost:9999/callback",
  redirectHost: "localhost",
  redirectIsLoopback: true,
  scope: ["gtasks"],
};

const env = (overrides: Partial<OAuthEnv> = {}): OAuthEnv => ({
  GOOGLE_CLIENT_ID: "google-client",
  GOOGLE_CLIENT_SECRET: "google-secret",
  ALLOWED_EMAILS: "me@example.com",
  ...overrides,
});

interface FakeCalls {
  complete: Array<Record<string, unknown>>;
  beginUpstream: Array<{ request: AuthRequest; data?: unknown }>;
  approved: number;
  denied: number;
}

function fakeOAuth(
  options: {
    remembered?: boolean;
    finish?: () => Promise<{
      request: AuthRequest;
      data: { verifier: string; redirectUri: string };
      headers: Headers;
    }>;
  } = {},
): { oauth: OAuthHelpers; calls: FakeCalls } {
  const calls: FakeCalls = { complete: [], beginUpstream: [], approved: 0, denied: 0 };
  const oauth = {
    parseAuthRequest: async () => authRequest,
    describeConsent: async () => consentDetails,
    beginConsent: async () => ({
      handle: "consent-handle",
      headers: new Headers({ "set-cookie": "__Host-oauth-consent=x; Secure" }),
    }),
    isConsentRemembered: async () => options.remembered ?? false,
    approveConsent: async () => {
      calls.approved++;
      return { request: authRequest, headers: new Headers() };
    },
    denyConsent: async () => {
      calls.denied++;
      return {
        request: authRequest,
        redirectTo: "http://localhost:9999/callback?error=access_denied&state=client-state",
        headers: new Headers(),
      };
    },
    beginUpstream: async (request: AuthRequest, upstreamOptions?: { data?: unknown; headers?: Headers }) => {
      calls.beginUpstream.push({ request, data: upstreamOptions?.data });
      return { state: "google-state", headers: upstreamOptions?.headers ?? new Headers() };
    },
    finishUpstream:
      options.finish ??
      (async () => ({
        request: authRequest,
        data: { verifier: "pkce-verifier", redirectUri: "https://tasks.example.com/callback" },
        headers: new Headers({ "set-cookie": "__Host-oauth-upstream=; Max-Age=0" }),
      })),
    completeAuthorization: async (input: Record<string, unknown>) => {
      calls.complete.push(input);
      return { redirectTo: "http://localhost:9999/callback?code=mcp-code&state=client-state" };
    },
  } as unknown as OAuthHelpers;
  return { oauth, calls };
}

interface GoogleCall {
  url: URL;
  body?: URLSearchParams;
}

function fakeGoogle(
  options: { tokens?: Record<string, unknown>; email?: string; verified?: boolean } = {},
): { fetch: FetchLike; calls: GoogleCall[] } {
  const calls: GoogleCall[] = [];
  return {
    calls,
    fetch: async (input, init = {}) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      calls.push({ url, body: init.body instanceof URLSearchParams ? init.body : undefined });
      if (url.origin === "https://oauth2.googleapis.com") {
        return new Response(
          JSON.stringify(
            options.tokens ?? {
              access_token: "google-access",
              refresh_token: "google-refresh",
              expires_in: 3600,
            },
          ),
          { headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.origin === "https://openidconnect.googleapis.com") {
        return new Response(
          JSON.stringify({
            email: options.email ?? "me@example.com",
            email_verified: options.verified ?? true,
          }),
          { headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.origin === "https://oauth2.googleapis.com") {
        return new Response("{}", { headers: { "Content-Type": "application/json" } });
      }
      return new Response("{}", { headers: { "Content-Type": "application/json" } });
    },
  };
}

function callbackRequest(query: string): Request {
  return new Request(`https://tasks.example.com/callback?${query}`);
}

describe("consentPage", () => {
  test("escapes client-provided values", () => {
    const html = consentPage(consentDetails, `handle-"quoted"`);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("Read and change your Google Tasks");
    expect(html).toContain("app on your computer");
    expect(html).toContain("handle-&quot;quoted&quot;");
  });
});

describe("handleAuthorizeGet", () => {
  test("renders the consent page with the browser-bound handle", async () => {
    const { oauth, calls } = fakeOAuth();
    const response = await handleAuthorizeGet(
      new Request("https://tasks.example.com/authorize?client_id=client-1"),
      env(),
      oauth,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toContain("__Host-oauth-consent");
    expect(await response.text()).toContain("consent-handle");
    expect(calls.beginUpstream).toHaveLength(0);
  });

  test("starts Google sign-in immediately when consent is remembered", async () => {
    const { oauth, calls } = fakeOAuth({ remembered: true });
    const response = await handleAuthorizeGet(
      new Request("https://tasks.example.com/authorize?client_id=client-1"),
      env({ CONSENT_SECRET: "x".repeat(32) }),
      oauth,
    );
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("Location")!);
    expect(location.origin).toBe("https://accounts.google.com");
    expect(location.searchParams.get("state")).toBe("google-state");
    expect(location.searchParams.get("redirect_uri")).toBe("https://tasks.example.com/callback");
    expect(location.searchParams.get("code_challenge")).toBeTruthy();
    expect(calls.beginUpstream[0]?.data).toMatchObject({
      redirectUri: "https://tasks.example.com/callback",
    });
  });

  test("does not remember consent with a short secret", async () => {
    const { oauth } = fakeOAuth({ remembered: true });
    const response = await handleAuthorizeGet(
      new Request("https://tasks.example.com/authorize?client_id=client-1"),
      env({ CONSENT_SECRET: "short" }),
      oauth,
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("consent-handle");
  });

  test("redirects when the helper provides a client redirect", async () => {
    const { oauth } = fakeOAuth();
    (oauth as unknown as { parseAuthRequest: () => Promise<AuthRequest> }).parseAuthRequest = async () => {
      throw Object.assign(new Error("bad request"), {
        redirectTo: "http://localhost:9999/callback?error=invalid_request&state=client-state",
      });
    };
    const response = await handleAuthorizeGet(
      new Request("https://tasks.example.com/authorize?client_id=client-1"),
      env(),
      oauth,
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toContain("error=invalid_request");
  });
});

describe("handleAuthorizePost", () => {
  const formRequest = (decision: string): Request =>
    new Request("https://tasks.example.com/authorize", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ handle: "consent-handle", decision }).toString(),
    });

  test("approves consent and redirects to Google", async () => {
    const { oauth, calls } = fakeOAuth();
    const response = await handleAuthorizePost(formRequest("approve"), env(), oauth);
    expect(calls.approved).toBe(1);
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get("Location")!).origin).toBe("https://accounts.google.com");
  });

  test("denies consent and redirects to the client", async () => {
    const { oauth, calls } = fakeOAuth();
    const response = await handleAuthorizePost(formRequest("deny"), env(), oauth);
    expect(calls.denied).toBe(1);
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toContain("error=access_denied");
  });
});

describe("handleCallback", () => {
  test("stores a verified allow-listed account and completes authorization", async () => {
    const { oauth, calls } = fakeOAuth();
    const { fetch, calls: googleCalls } = fakeGoogle();
    const response = await handleCallback(callbackRequest("state=google-state&code=google-code"), env(), oauth, fetch);
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toContain("code=mcp-code");
    expect(googleCalls[0]?.body?.get("grant_type")).toBe("authorization_code");
    expect(googleCalls[0]?.body?.get("code_verifier")).toBe("pkce-verifier");
    expect(calls.complete).toHaveLength(1);
    expect(calls.complete[0]?.userId).toBe("me@example.com");
    expect(calls.complete[0]?.props).toEqual({ email: "me@example.com", refreshToken: "google-refresh" });
  });

  test("rejects an account outside the allow list", async () => {
    const { oauth, calls } = fakeOAuth();
    const { fetch, calls: googleCalls } = fakeGoogle({ email: "other@example.com" });
    const response = await handleCallback(
      callbackRequest("state=google-state&code=google-code"),
      env(),
      oauth,
      fetch,
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toContain("error=access_denied");
    expect(calls.complete).toHaveLength(0);
    const revoke = googleCalls.find(call => call.url.pathname === "/revoke");
    expect(revoke?.body?.get("token")).toBe("google-refresh");
  });

  test("rejects an unverified Google email", async () => {
    const { oauth, calls } = fakeOAuth();
    const { fetch } = fakeGoogle({ email: "me@example.com", verified: false });
    const response = await handleCallback(
      callbackRequest("state=google-state&code=google-code"),
      env(),
      oauth,
      fetch,
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toContain("error=access_denied");
    expect(calls.complete).toHaveLength(0);
  });

  test("fails when Google returns no refresh token", async () => {
    const { oauth, calls } = fakeOAuth();
    const { fetch } = fakeGoogle({ tokens: { access_token: "only-access" } });
    const response = await handleCallback(
      callbackRequest("state=google-state&code=google-code"),
      env(),
      oauth,
      fetch,
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toContain("error=access_denied");
    expect(calls.complete).toHaveLength(0);
  });

  test("forwards a Google decline", async () => {
    const { oauth, calls } = fakeOAuth();
    const { fetch, calls: googleCalls } = fakeGoogle();
    const response = await handleCallback(callbackRequest("state=google-state&error=access_denied"), env(), oauth, fetch);
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toContain("error=access_denied");
    expect(googleCalls).toHaveLength(0);
    expect(calls.complete).toHaveLength(0);
  });

  test("rejects an invalid or replayed state locally", async () => {
    const { oauth } = fakeOAuth({
      finish: async () => {
        throw Object.assign(new Error("state expired"), { description: "This sign-in expired." });
      },
    });
    const response = await handleCallback(callbackRequest("state=bad&code=google-code"), env(), oauth, fakeGoogle().fetch);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("This sign-in expired.");
  });
});