import { describe, expect, test } from "bun:test";
import { canonicalizeRequest } from "../src/canonical";

const origin = "https://tasks.example.com";

describe("canonicalizeRequest", () => {
  test("removes trailing slashes from endpoints", async () => {
    const request = await canonicalizeRequest(new Request(`${origin}/mcp/`));
    expect(new URL(request.url).pathname).toBe("/mcp");
  });

  test("keeps the root path", async () => {
    const request = await canonicalizeRequest(new Request(`${origin}/`));
    expect(new URL(request.url).pathname).toBe("/");
  });

  test("maps the root protected-resource metadata and trailing slash to the MCP document", async () => {
    const root = await canonicalizeRequest(
      new Request(`${origin}/.well-known/oauth-protected-resource`),
    );
    expect(new URL(root.url).pathname).toBe("/.well-known/oauth-protected-resource/mcp");

    const slash = await canonicalizeRequest(
      new Request(`${origin}/.well-known/oauth-protected-resource/mcp/`),
    );
    expect(new URL(slash.url).pathname).toBe("/.well-known/oauth-protected-resource/mcp");
  });

  test("canonicalizes a trailing-slash resource query parameter", async () => {
    const request = await canonicalizeRequest(
      new Request(`${origin}/authorize?resource=${encodeURIComponent(`${origin}/mcp/`)}&state=x`),
    );
    const url = new URL(request.url);
    expect(url.searchParams.get("resource")).toBe(`${origin}/mcp`);
    expect(url.searchParams.get("state")).toBe("x");
  });

  test("keeps other resource values", async () => {
    const request = await canonicalizeRequest(
      new Request(`${origin}/authorize?resource=${encodeURIComponent("https://other.example/mcp/")}`),
    );
    expect(new URL(request.url).searchParams.get("resource")).toBe("https://other.example/mcp/");
  });

  test("canonicalizes a trailing-slash resource in a form body", async () => {
    const request = await canonicalizeRequest(
      new Request(`${origin}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: "code",
          resource: `${origin}/mcp/`,
        }).toString(),
      }),
    );
    const body = new URLSearchParams(await request.text());
    expect(body.get("resource")).toBe(`${origin}/mcp`);
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("code")).toBe("code");
  });

  test("leaves JSON bodies untouched", async () => {
    const request = await canonicalizeRequest(
      new Request(`${origin}/mcp/`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ resource: `${origin}/mcp/` }),
      }),
    );
    expect(new URL(request.url).pathname).toBe("/mcp");
    expect(await request.json()).toEqual({ resource: `${origin}/mcp/` });
  });
});