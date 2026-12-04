import type {
  ApprovedConsent,
  AuthRequest,
  ConsentDescription,
  ConsentTransaction,
  OAuthHelpers,
  ResumedUpstream,
  UpstreamTransaction,
} from "@cloudflare/workers-oauth-provider";
import { isEmailAllowed, parseAllowedEmails } from "./allowlist";
import type { AuthProps, Env } from "./env";
import {
  GoogleAuthError,
  buildGoogleAuthUrl,
  exchangeGoogleCode,
  fetchGoogleEmail,
  defaultFetch,
  revokeGoogleToken,
  type FetchLike,
} from "./google";
import { errorPage, escapeHtml, page } from "./html";

export type OAuthEnv = Pick<
  Env,
  "GOOGLE_CLIENT_ID" | "GOOGLE_CLIENT_SECRET" | "ALLOWED_EMAILS" | "CONSENT_SECRET"
>;

interface UpstreamData {
  verifier: string;
  redirectUri: string;
}

const SCOPE_LABELS: Record<string, string> = {
  gtasks: "Read and change your Google Tasks",
};

function scopeLabel(scope: string): string {
  return SCOPE_LABELS[scope] ?? scope;
}

function effectiveScopes(request: AuthRequest): string[] {
  if (!request.scope.length) return Object.keys(SCOPE_LABELS);
  return request.scope.filter(scope => scope in SCOPE_LABELS);
}

function unsupportedScopes(request: AuthRequest): string[] {
  return request.scope.filter(scope => !(scope in SCOPE_LABELS));
}

export function consentPage(details: ConsentDescription, handle: string): string {
  const name = escapeHtml(details.clientName);
  const publisher = details.clientDomain
    ? `<p class="muted">Published by <strong>${escapeHtml(details.clientDomain)}</strong>.</p>`
    : `<p class="muted">This app registered itself; its name is not verified.</p>`;
  const scopes = details.scope
    .map(scope => `<li>${escapeHtml(scopeLabel(scope))} <span class="muted">(${escapeHtml(scope)})</span></li>`)
    .join("");
  const loopback = details.redirectIsLoopback
    ? `<p class="warning"><strong>This sends access to an app on your computer.</strong> Continue only if you just started signing in from it.</p>`
    : "";
  return page(
    `Authorize ${details.clientName}`,
    `<h1>Allow ${name} to use your Google Tasks?</h1>
${publisher}
<div class="card">
  <p>The app will be able to:</p>
  <ul>${scopes}</ul>
  <p>After you continue, Google will ask you to sign in and grant access.</p>
  <p class="muted">Access will be sent to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
  ${loopback}
</div>
<form method="post">
  <input type="hidden" name="handle" value="${escapeHtml(handle)}">
  <button name="decision" value="approve">Allow</button>
  <button class="secondary" name="decision" value="deny">Deny</button>
</form>`,
  );
}

function responseWithLocation(headers: Headers, location: string, status = 302): Response {
  headers.set("Location", location);
  return new Response(null, { status, headers });
}

function redirectToError(request: AuthRequest, code: string, description: string, headers: Headers): Response {
  const url = new URL(request.redirectUri);
  url.searchParams.set("error", code);
  if (description) url.searchParams.set("error_description", description);
  if (request.state) url.searchParams.set("state", request.state);
  if (request.issuer) url.searchParams.set("iss", request.issuer);
  return responseWithLocation(headers, url.toString());
}

function helperError(error: unknown, headers = new Headers()): Response {
  const candidate = error as { redirectTo?: unknown; description?: unknown };
  if (typeof candidate?.redirectTo === "string") {
    return responseWithLocation(headers, candidate.redirectTo);
  }
  if (typeof candidate?.description === "string") {
    return errorPage("Authorization failed", candidate.description, 400);
  }
  console.error("OAuth helper failed:", error);
  return errorPage("Authorization failed", "The authorization request could not be completed.", 500);
}

function configurationError(env: OAuthEnv): Response | undefined {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    return errorPage(
      "Server not configured",
      "Set the GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET Worker secrets before signing in.",
      503,
    );
  }
  if (!parseAllowedEmails(env.ALLOWED_EMAILS).length) {
    return errorPage(
      "Server not configured",
      "Set the ALLOWED_EMAILS Worker secret to at least one Google account before signing in.",
      503,
    );
  }
  return undefined;
}

function rememberConsent(env: OAuthEnv): { secret: string } | undefined {
  const secret = env.CONSENT_SECRET?.trim();
  return secret && secret.length >= 32 ? { secret } : undefined;
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomToken(bytes = 32): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

function googleRedirectUri(request: Request): string {
  return `${new URL(request.url).origin}/callback`;
}

async function beginGoogleSignIn(
  request: Request,
  authRequest: AuthRequest,
  env: OAuthEnv,
  oauth: OAuthHelpers,
  headers: Headers,
): Promise<Response> {
  const verifier = randomToken();
  const redirectUri = googleRedirectUri(request);
  const upstream = (await oauth.beginUpstream(authRequest, {
    data: { verifier, redirectUri } satisfies UpstreamData,
    headers,
  })) as UpstreamTransaction;
  const url = buildGoogleAuthUrl({
    clientId: env.GOOGLE_CLIENT_ID,
    redirectUri,
    state: upstream.state,
    codeChallenge: await pkceChallenge(verifier),
  });
  return responseWithLocation(upstream.headers, url);
}

export async function handleAuthorizeGet(
  request: Request,
  env: OAuthEnv,
  oauth: OAuthHelpers,
): Promise<Response> {
  try {
    const missing = configurationError(env);
    if (missing) return missing;
    const authRequest = await oauth.parseAuthRequest(request);
    const unsupported = unsupportedScopes(authRequest);
    if (unsupported.length) {
      return redirectToError(
        authRequest,
        "invalid_scope",
        `Unsupported scope: ${unsupported.join(", ")}.`,
        new Headers(),
      );
    }
    const details = await oauth.describeConsent(authRequest);
    const remember = rememberConsent(env);
    if (remember && (await oauth.isConsentRemembered(request, authRequest, remember))) {
      return beginGoogleSignIn(request, authRequest, env, oauth, new Headers());
    }
    const consent = (await oauth.beginConsent(authRequest)) as ConsentTransaction;
    consent.headers.set("Content-Type", "text/html; charset=utf-8");
    consent.headers.set("Cache-Control", "no-store");
    const shown = { ...details, scope: effectiveScopes(authRequest) };
    return new Response(consentPage(shown, consent.handle), { headers: consent.headers });
  } catch (error) {
    return helperError(error);
  }
}

export async function handleAuthorizePost(
  request: Request,
  env: OAuthEnv,
  oauth: OAuthHelpers,
): Promise<Response> {
  try {
    const missing = configurationError(env);
    if (missing) return missing;
    const form = await request.formData();
    const handle = String(form.get("handle") ?? "");
    if (form.get("decision") !== "approve") {
      const denied = (await oauth.denyConsent(request, handle, {
        description: "The user declined this request.",
      })) as { headers: Headers; redirectTo: string };
      return responseWithLocation(denied.headers, denied.redirectTo);
    }
    const remember = rememberConsent(env);
    const approved = (await oauth.approveConsent(
      request,
      handle,
      remember ? { remember } : undefined,
    )) as ApprovedConsent;
    return beginGoogleSignIn(request, approved.request, env, oauth, approved.headers);
  } catch (error) {
    return helperError(error);
  }
}

export async function handleCallback(
  request: Request,
  env: OAuthEnv,
  oauth: OAuthHelpers,
  fetchImpl: FetchLike = defaultFetch,
): Promise<Response> {
  let resumed: ResumedUpstream<UpstreamData>;
  try {
    resumed = await oauth.finishUpstream<UpstreamData>(request);
  } catch (error) {
    return helperError(error);
  }

  const url = new URL(request.url);
  const headers = resumed.headers;
  if (url.searchParams.has("error")) {
    return redirectToError(
      resumed.request,
      "access_denied",
      "Google sign-in was declined or failed.",
      headers,
    );
  }

  const code = url.searchParams.get("code");
  if (!code) return errorPage("Sign-in failed", "Google did not return an authorization code.", 400);
  if (typeof resumed.data?.verifier !== "string" || typeof resumed.data?.redirectUri !== "string") {
    return errorPage("Sign-in failed", "The Google sign-in state is invalid. Start again.", 400);
  }

  let tokens;
  let email: string;
  try {
    tokens = await exchangeGoogleCode(
      {
        clientId: env.GOOGLE_CLIENT_ID,
        clientSecret: env.GOOGLE_CLIENT_SECRET,
        code,
        codeVerifier: resumed.data.verifier,
        redirectUri: resumed.data.redirectUri,
      },
      fetchImpl,
    );
    if (!tokens.refresh_token) {
      return redirectToError(
        resumed.request,
        "access_denied",
        "Google did not return a refresh token. Remove this app from your Google account permissions and try again.",
        headers,
      );
    }
    email = await fetchGoogleEmail(tokens.access_token, fetchImpl);
  } catch (error) {
    console.error("Google sign-in failed:", error);
    const description =
      error instanceof GoogleAuthError ? error.message : "Google sign-in failed. Try again.";
    return redirectToError(resumed.request, "access_denied", description, headers);
  }

  if (!isEmailAllowed(env.ALLOWED_EMAILS, email)) {
    console.warn("Denied Google account:", email);
    await revokeGoogleToken(tokens.refresh_token, fetchImpl);
    return redirectToError(
      resumed.request,
      "access_denied",
      "This Google account is not allowed to use this server.",
      headers,
    );
  }

  const props: AuthProps = { email, refreshToken: tokens.refresh_token };
  const { redirectTo } = await oauth.completeAuthorization({
    request: resumed.request,
    userId: email,
    metadata: { email },
    scope: effectiveScopes(resumed.request),
    props,
  });
  return responseWithLocation(headers, redirectTo);
}