import type { Task, TaskList } from "./tasks";

export const TASKS_API = "https://tasks.googleapis.com/tasks/v1";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";
export const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
export const GOOGLE_TASKS_SCOPE = "https://www.googleapis.com/auth/tasks";
export const GOOGLE_OAUTH_SCOPES = `openid email ${GOOGLE_TASKS_SCOPE}`;

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

// Cloudflare's global fetch must not be called with a foreign `this`.
export const defaultFetch: FetchLike = (input, init) => globalThis.fetch(input, init);

export class GoogleApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "GoogleApiError";
  }
}

export class GoogleAuthError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "GoogleAuthError";
  }
}

export interface GoogleTokens {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  id_token?: string;
  scope?: string;
  token_type?: string;
}

interface CachedToken {
  accessToken: string;
  expiresAt: number;
}

const tokenCache = new Map<string, CachedToken>();
const MAX_CACHE_ENTRIES = 64;

function cacheKey(clientId: string, refreshToken: string): string {
  return `${clientId}\u0000${refreshToken}`;
}

function readCachedToken(clientId: string, refreshToken: string): string | undefined {
  const key = cacheKey(clientId, refreshToken);
  const cached = tokenCache.get(key);
  if (!cached) return undefined;
  if (Date.now() >= cached.expiresAt) {
    tokenCache.delete(key);
    return undefined;
  }
  return cached.accessToken;
}

function storeCachedToken(clientId: string, refreshToken: string, tokens: GoogleTokens): void {
  if (tokenCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = tokenCache.keys().next().value;
    if (oldest !== undefined) tokenCache.delete(oldest);
  }
  tokenCache.set(cacheKey(clientId, refreshToken), {
    accessToken: tokens.access_token,
    expiresAt: Date.now() + Math.max(0, (tokens.expires_in ?? 3600) - 60) * 1000,
  });
}

function invalidateCachedToken(clientId: string, refreshToken: string): void {
  tokenCache.delete(cacheKey(clientId, refreshToken));
}

async function readGoogleError(response: Response): Promise<{ code?: string; message: string }> {
  const data = (await response.json().catch(() => ({}))) as {
    error?: string | { message?: string };
    error_description?: string;
  };
  const code = typeof data.error === "string" ? data.error : undefined;
  const message =
    typeof data.error_description === "string"
      ? data.error_description
      : typeof data.error === "object" && typeof data.error?.message === "string"
        ? data.error.message
        : response.statusText || "unknown error";
  return { code, message };
}

export async function exchangeGoogleCode(
  options: {
    clientId: string;
    clientSecret: string;
    code: string;
    codeVerifier: string;
    redirectUri: string;
  },
  fetchImpl: FetchLike = defaultFetch,
): Promise<GoogleTokens> {
  const response = await fetchImpl(GOOGLE_TOKEN_URL, {
    method: "POST",
    body: new URLSearchParams({
      client_id: options.clientId,
      client_secret: options.clientSecret,
      grant_type: "authorization_code",
      code: options.code,
      code_verifier: options.codeVerifier,
      redirect_uri: options.redirectUri,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    const error = await readGoogleError(response);
    throw new GoogleAuthError(`Google OAuth failed (${response.status}: ${error.code ?? "unknown error"}).`, error.code);
  }
  const tokens = (await response.json()) as GoogleTokens;
  if (!tokens.access_token) throw new GoogleAuthError("Google OAuth returned no access token.");
  return tokens;
}

export async function refreshGoogleAccessToken(
  options: { clientId: string; clientSecret: string; refreshToken: string },
  fetchImpl: FetchLike = defaultFetch,
): Promise<GoogleTokens> {
  const response = await fetchImpl(GOOGLE_TOKEN_URL, {
    method: "POST",
    body: new URLSearchParams({
      client_id: options.clientId,
      client_secret: options.clientSecret,
      grant_type: "refresh_token",
      refresh_token: options.refreshToken,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    const error = await readGoogleError(response);
    throw new GoogleAuthError(`Google OAuth failed (${response.status}: ${error.code ?? "unknown error"}).`, error.code);
  }
  const tokens = (await response.json()) as GoogleTokens;
  if (!tokens.access_token) throw new GoogleAuthError("Google OAuth returned no access token.");
  return tokens;
}

export async function fetchGoogleEmail(accessToken: string, fetchImpl: FetchLike = defaultFetch): Promise<string> {
  const response = await fetchImpl(GOOGLE_USERINFO_URL, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new GoogleAuthError(`Google userinfo failed (${response.status}).`);
  }
  const data = (await response.json()) as { email?: unknown; email_verified?: unknown };
  if (typeof data.email !== "string" || !data.email.trim()) {
    throw new GoogleAuthError("Google returned no account email.");
  }
  if (data.email_verified !== true) {
    throw new GoogleAuthError("Google account email is not verified.");
  }
  return data.email.trim().toLowerCase();
}

export async function revokeGoogleToken(token: string, fetchImpl: FetchLike = defaultFetch): Promise<void> {
  try {
    await fetchImpl(GOOGLE_REVOKE_URL, {
      method: "POST",
      body: new URLSearchParams({ token }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    // Best effort: the token is discarded either way.
  }
}

export function buildGoogleAuthUrl(options: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}): string {
  const url = new URL(GOOGLE_AUTH_URL);
  url.search = new URLSearchParams({
    client_id: options.clientId,
    redirect_uri: options.redirectUri,
    response_type: "code",
    scope: GOOGLE_OAUTH_SCOPES,
    access_type: "offline",
    prompt: "consent",
    state: options.state,
    code_challenge: options.codeChallenge,
    code_challenge_method: "S256",
  }).toString();
  return url.toString();
}

export class GoogleTasks {
  private readonly fetchImpl: FetchLike;

  constructor(
    private readonly options: {
      clientId: string;
      clientSecret: string;
      refreshToken: string;
      fetchImpl?: FetchLike;
    },
  ) {
    this.fetchImpl = options.fetchImpl ?? defaultFetch;
  }

  private get refreshToken(): string {
    return this.options.refreshToken;
  }

  async token(): Promise<string> {
    const cached = readCachedToken(this.options.clientId, this.refreshToken);
    if (cached) return cached;
    try {
      const tokens = await refreshGoogleAccessToken(
        {
          clientId: this.options.clientId,
          clientSecret: this.options.clientSecret,
          refreshToken: this.refreshToken,
        },
        this.fetchImpl,
      );
      storeCachedToken(this.options.clientId, this.refreshToken, tokens);
      return tokens.access_token;
    } catch (error) {
      if (error instanceof GoogleAuthError && error.code === "invalid_grant") {
        throw new GoogleAuthError(
          "Google access was revoked. Reconnect this MCP client to sign in again.",
          error.code,
        );
      }
      throw error;
    }
  }

  async request<T>(
    path: string,
    options: {
      method?: string;
      body?: unknown;
      query?: Record<string, string | number | boolean | undefined | null>;
    } = {},
  ): Promise<T> {
    const url = new URL(`${TASKS_API}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value != null) url.searchParams.set(key, String(value));
    }
    const fetchImpl = this.fetchImpl;
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await fetchImpl(url, {
        method: options.method ?? "GET",
        headers: {
          Authorization: `Bearer ${await this.token()}`,
          ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: AbortSignal.timeout(30_000),
      });
      if (response.status === 401 && attempt === 0) {
        invalidateCachedToken(this.options.clientId, this.refreshToken);
        continue;
      }
      if (!response.ok) {
        const data = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
        throw new GoogleApiError(
          `Google Tasks (${response.status}): ${data.error?.message ?? response.statusText}`,
          response.status,
        );
      }
      return (response.status === 204 ? null : await response.json()) as T;
    }
    throw new GoogleApiError("Google Tasks request failed after token refresh.", 401);
  }

  getList(list = "@default"): Promise<TaskList> {
    return this.request(`/users/@me/lists/${encodeURIComponent(list)}`);
  }

  async lists(): Promise<TaskList[]> {
    const lists: TaskList[] = [];
    let pageToken: string | undefined;
    do {
      const data = await this.request<{ items?: TaskList[]; nextPageToken?: string }>("/users/@me/lists", {
        query: { maxResults: 1000, pageToken },
      });
      lists.push(...(data.items ?? []));
      pageToken = data.nextPageToken;
    } while (pageToken);
    return lists;
  }

  async list(list = "@default"): Promise<Task[]> {
    const tasks: Task[] = [];
    let pageToken: string | undefined;
    do {
      const data = await this.request<{ items?: Task[]; nextPageToken?: string }>(
        `/lists/${encodeURIComponent(list)}/tasks`,
        {
          query: {
            maxResults: 100,
            showCompleted: true,
            showHidden: true,
            showDeleted: false,
            showAssigned: true,
            pageToken,
          },
        },
      );
      tasks.push(...(data.items ?? []).filter(task => !task.deleted));
      pageToken = data.nextPageToken;
    } while (pageToken);
    return tasks;
  }

  add(
    list: string,
    title: string,
    parent: string | null = null,
    notes = "",
    previous?: string | null,
    due?: string | null,
  ): Promise<Task> {
    return this.request(`/lists/${encodeURIComponent(list)}/tasks`, {
      method: "POST",
      body: { title, notes, ...(due != null && { due }) },
      query: { parent, previous },
    });
  }

  edit(list: string, task: string, fields: Record<string, unknown>): Promise<Task> {
    return this.request(`/lists/${encodeURIComponent(list)}/tasks/${encodeURIComponent(task)}`, {
      method: "PATCH",
      body: fields,
    });
  }

  setDone(list: string, task: string, done: boolean): Promise<Task> {
    return this.edit(list, task, done ? { status: "completed" } : { status: "needsAction", completed: null });
  }

  delete(list: string, task: string): Promise<null> {
    return this.request(`/lists/${encodeURIComponent(list)}/tasks/${encodeURIComponent(task)}`, {
      method: "DELETE",
    });
  }

  move(
    list: string,
    task: string,
    options: { parent?: string | null; previous?: string | null } = {},
  ): Promise<Task> {
    return this.request(`/lists/${encodeURIComponent(list)}/tasks/${encodeURIComponent(task)}/move`, {
      method: "POST",
      query: { parent: options.parent, previous: options.previous },
    });
  }
}