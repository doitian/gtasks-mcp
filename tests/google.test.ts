import { describe, expect, test } from "bun:test";
import {
  GOOGLE_TASKS_SCOPE,
  GoogleApiError,
  GoogleAuthError,
  GoogleTasks,
  buildGoogleAuthUrl,
  exchangeGoogleCode,
  fetchGoogleEmail,
  refreshGoogleAccessToken,
  type FetchLike,
} from "../src/google";

interface Recorded {
  url: URL;
  init: RequestInit;
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function recordingFetch(
  handler: (call: Recorded, index: number) => Response | Promise<Response>,
): { fetch: FetchLike; calls: Recorded[] } {
  const calls: Recorded[] = [];
  return {
    calls,
    fetch: async (input, init = {}) => {
      const call = { url: new URL(input instanceof Request ? input.url : String(input)), init };
      calls.push(call);
      return handler(call, calls.length - 1);
    },
  };
}

function tokenResponse(accessToken: string, expiresIn = 3600): Response {
  return jsonResponse({ access_token: accessToken, expires_in: expiresIn, token_type: "Bearer" });
}

describe("buildGoogleAuthUrl", () => {
  test("includes offline access, PKCE, and the Tasks scope", () => {
    const url = new URL(
      buildGoogleAuthUrl({
        clientId: "client",
        redirectUri: "https://tasks.example.com/callback",
        state: "state-1",
        codeChallenge: "challenge",
      }),
    );
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url.searchParams.get("client_id")).toBe("client");
    expect(url.searchParams.get("redirect_uri")).toBe("https://tasks.example.com/callback");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("scope")).toContain(GOOGLE_TASKS_SCOPE);
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("state")).toBe("state-1");
    expect(url.searchParams.get("code_challenge")).toBe("challenge");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  });
});

describe("exchangeGoogleCode", () => {
  test("posts an authorization_code exchange with the PKCE verifier", async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse({ access_token: "access", refresh_token: "refresh", expires_in: 3600 }),
    );
    const tokens = await exchangeGoogleCode(
      {
        clientId: "client",
        clientSecret: "secret",
        code: "code-1",
        codeVerifier: "verifier",
        redirectUri: "https://tasks.example.com/callback",
      },
      fetch,
    );
    expect(tokens.refresh_token).toBe("refresh");
    expect(calls[0]?.url.toString()).toBe("https://oauth2.googleapis.com/token");
    const body = calls[0]?.init.body as URLSearchParams;
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("code")).toBe("code-1");
    expect(body.get("code_verifier")).toBe("verifier");
    expect(body.get("redirect_uri")).toBe("https://tasks.example.com/callback");
    expect(body.get("client_secret")).toBe("secret");
  });

  test("surfaces invalid_grant", async () => {
    const { fetch } = recordingFetch(() => jsonResponse({ error: "invalid_grant" }, 400));
    const error = await exchangeGoogleCode(
      { clientId: "c", clientSecret: "s", code: "x", codeVerifier: "v", redirectUri: "https://x/cb" },
      fetch,
    ).catch(value => value);
    expect(error).toBeInstanceOf(GoogleAuthError);
    expect(error.code).toBe("invalid_grant");
  });
});

describe("refreshGoogleAccessToken", () => {
  test("posts a refresh_token grant", async () => {
    const { fetch, calls } = recordingFetch(() => tokenResponse("access-2"));
    const tokens = await refreshGoogleAccessToken(
      { clientId: "client", clientSecret: "secret", refreshToken: "refresh-1" },
      fetch,
    );
    expect(tokens.access_token).toBe("access-2");
    const body = calls[0]?.init.body as URLSearchParams;
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe("refresh-1");
  });
});

describe("fetchGoogleEmail", () => {
  test("returns a verified email", async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse({ email: "Me@Example.com", email_verified: true }),
    );
    expect(await fetchGoogleEmail("access", fetch)).toBe("me@example.com");
    expect(new Headers(calls[0]?.init.headers).get("Authorization")).toBe("Bearer access");
  });

  test("rejects unverified email", async () => {
    const { fetch } = recordingFetch(() => jsonResponse({ email: "me@example.com", email_verified: false }));
    await expect(fetchGoogleEmail("access", fetch)).rejects.toThrow("not verified");
  });

  test("rejects a missing email", async () => {
    const { fetch } = recordingFetch(() => jsonResponse({ email_verified: true }));
    await expect(fetchGoogleEmail("access", fetch)).rejects.toThrow("no account email");
  });
});

describe("GoogleTasks", () => {
  test("refreshes once and caches the access token", async () => {
    const { fetch, calls } = recordingFetch(call => {
      if (call.url.origin === "https://oauth2.googleapis.com") return tokenResponse("access-1");
      return jsonResponse({ items: [] });
    });
    const api = new GoogleTasks({
      clientId: "cache-client",
      clientSecret: "secret",
      refreshToken: "cache-refresh",
      fetchImpl: fetch,
    });
    await api.lists();
    await api.lists();
    expect(calls.filter(call => call.url.origin === "https://oauth2.googleapis.com")).toHaveLength(1);
    expect(calls.filter(call => call.url.hostname === "tasks.googleapis.com")).toHaveLength(2);
  });

  test("retries once after a 401 with a fresh token", async () => {
    let tasksCalls = 0;
    const { fetch, calls } = recordingFetch(call => {
      if (call.url.origin === "https://oauth2.googleapis.com") {
        return tokenResponse(`access-${calls.filter(item => item.url.origin === "https://oauth2.googleapis.com").length}`);
      }
      tasksCalls++;
      return tasksCalls === 1 ? jsonResponse({ error: { message: "expired" } }, 401) : jsonResponse({ items: [] });
    });
    const api = new GoogleTasks({
      clientId: "retry-client",
      clientSecret: "secret",
      refreshToken: "retry-refresh",
      fetchImpl: fetch,
    });
    expect(await api.lists()).toEqual([]);
    expect(calls.filter(call => call.url.origin === "https://oauth2.googleapis.com")).toHaveLength(2);
    expect(tasksCalls).toBe(2);
  });

  test("paginates lists and tasks", async () => {
    const { fetch, calls } = recordingFetch(call => {
      if (call.url.origin === "https://oauth2.googleapis.com") return tokenResponse("access");
      if (call.url.pathname.includes("/users/@me/lists")) {
        return call.url.searchParams.get("pageToken")
          ? jsonResponse({ items: [{ id: "list-2", title: "Second" }] })
          : jsonResponse({ items: [{ id: "list-1", title: "First" }], nextPageToken: "next-list" });
      }
      return call.url.searchParams.get("pageToken")
        ? jsonResponse({ items: [{ id: "task-2" }] })
        : jsonResponse({ items: [{ id: "task-1" }, { id: "deleted", deleted: true }], nextPageToken: "next-task" });
    });
    const api = new GoogleTasks({
      clientId: "page-client",
      clientSecret: "secret",
      refreshToken: "page-refresh",
      fetchImpl: fetch,
    });
    expect((await api.lists()).map(list => list.id)).toEqual(["list-1", "list-2"]);
    expect((await api.list()).map(task => task.id)).toEqual(["task-1", "task-2"]);
    const taskCalls = calls.filter(call => call.url.pathname.endsWith("/tasks"));
    expect(taskCalls[0]?.url.searchParams.get("showCompleted")).toBe("true");
    expect(taskCalls[0]?.url.searchParams.get("showHidden")).toBe("true");
    expect(taskCalls[0]?.url.searchParams.get("pageToken")).toBeNull();
    expect(taskCalls[1]?.url.searchParams.get("pageToken")).toBe("next-task");
  });

  test("add sends title, notes, due, and parent", async () => {
    const { fetch, calls } = recordingFetch(call => {
      if (call.url.origin === "https://oauth2.googleapis.com") return tokenResponse("access");
      return jsonResponse({ id: "new-task" });
    });
    const api = new GoogleTasks({
      clientId: "add-client",
      clientSecret: "secret",
      refreshToken: "add-refresh",
      fetchImpl: fetch,
    });
    await api.add("@default", "Title", "parent-1", "Notes", undefined, "2026-09-14T00:00:00.000Z");
    const request = calls.find(call => call.url.hostname === "tasks.googleapis.com")!;
    expect(request.url.pathname).toBe("/tasks/v1/lists/%40default/tasks");
    expect(request.init.method).toBe("POST");
    expect(request.url.searchParams.get("parent")).toBe("parent-1");
    expect(JSON.parse(String(request.init.body))).toEqual({
      title: "Title",
      notes: "Notes",
      due: "2026-09-14T00:00:00.000Z",
    });
  });

  test("edit, done, and move use the expected endpoints", async () => {
    const { fetch, calls } = recordingFetch(call => {
      if (call.url.origin === "https://oauth2.googleapis.com") return tokenResponse("access");
      if (call.url.pathname.endsWith("/move")) return jsonResponse({ id: "task-1", parent: "p" });
      if (call.url.pathname.includes("/tasks/")) return jsonResponse({ id: "task-1", status: "completed" });
      return jsonResponse({});
    });
    const api = new GoogleTasks({
      clientId: "mutate-client",
      clientSecret: "secret",
      refreshToken: "mutate-refresh",
      fetchImpl: fetch,
    });
    await api.edit("@default", "task-1", { title: "New", due: null });
    await api.setDone("@default", "task-1", true);
    await api.move("@default", "task-1", { parent: "p", previous: "s" });

    const edit = calls.find(call => call.url.pathname.endsWith("/tasks/task-1"))!;
    expect(edit.init.method).toBe("PATCH");
    expect(JSON.parse(String(edit.init.body))).toEqual({ title: "New", due: null });

    const move = calls.find(call => call.url.pathname.endsWith("/move"))!;
    expect(move.init.method).toBe("POST");
    expect(move.url.searchParams.get("parent")).toBe("p");
    expect(move.url.searchParams.get("previous")).toBe("s");
  });

  test("calls fetch without binding it to the client instance", async () => {
    const receivers: unknown[] = [];
    const fake = function (this: unknown, input: RequestInfo | URL) {
      receivers.push(this);
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === "https://oauth2.googleapis.com") return Promise.resolve(tokenResponse("access"));
      return Promise.resolve(jsonResponse({ items: [] }));
    } as FetchLike;
    const api = new GoogleTasks({
      clientId: "this-client",
      clientSecret: "secret",
      refreshToken: "this-refresh",
      fetchImpl: fake,
    });
    await api.lists();
    expect(receivers.length).toBeGreaterThan(1);
    expect(receivers.every(receiver => receiver === undefined || receiver === globalThis)).toBe(true);
  });

  test("throws a typed error with the Google message", async () => {
    const { fetch } = recordingFetch(call => {
      if (call.url.origin === "https://oauth2.googleapis.com") return tokenResponse("access");
      return jsonResponse({ error: { message: "Task not found" } }, 404);
    });
    const api = new GoogleTasks({
      clientId: "error-client",
      clientSecret: "secret",
      refreshToken: "error-refresh",
      fetchImpl: fetch,
    });
    const error = await api.getList("@default").catch(value => value);
    expect(error).toBeInstanceOf(GoogleApiError);
    expect(error.status).toBe(404);
    expect(error.message).toBe("Google Tasks (404): Task not found");
  });
});