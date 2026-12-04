const MCP_PATH = "/mcp";
const PROTECTED_RESOURCE_PREFIX = "/.well-known/oauth-protected-resource";

function canonicalResource(origin: string, value: string): string {
  try {
    const url = new URL(value);
    if (url.origin === origin && url.pathname.replace(/\/+$/, "") === MCP_PATH) {
      url.pathname = MCP_PATH;
      return url.toString();
    }
  } catch {
    // Not an absolute URL; leave it for the provider to reject.
  }
  return value;
}

function rewriteResources(params: URLSearchParams, origin: string): boolean {
  const resources = params.getAll("resource");
  if (!resources.length) return false;
  params.delete("resource");
  for (const resource of resources) params.append("resource", canonicalResource(origin, resource));
  return true;
}

export async function canonicalizeRequest(request: Request): Promise<Request> {
  const url = new URL(request.url);
  const origin = url.origin;
  let changed = false;

  if (url.pathname !== "/" && url.pathname.endsWith("/")) {
    url.pathname = url.pathname.replace(/\/+$/, "");
    changed = true;
  }

  if (url.pathname === PROTECTED_RESOURCE_PREFIX) {
    url.pathname = `${PROTECTED_RESOURCE_PREFIX}${MCP_PATH}`;
    changed = true;
  }

  if (rewriteResources(url.searchParams, origin)) changed = true;

  let body: string | undefined;
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (request.method === "POST" && contentType.includes("application/x-www-form-urlencoded")) {
    const params = new URLSearchParams(await request.clone().text());
    if (rewriteResources(params, origin)) {
      body = params.toString();
      changed = true;
    }
  }

  if (!changed) return request;
  if (body === undefined) return new Request(url, request);

  const headers = new Headers(request.headers);
  headers.delete("content-length");
  return new Request(url, {
    method: request.method,
    headers,
    body,
    redirect: request.redirect,
    signal: request.signal,
  });
}