# Google Tasks MCP

A remote [MCP](https://modelcontextprotocol.io) server for Google Tasks, running on a
Cloudflare Worker. It exposes the same operations as the
[`gtasks` CLI](https://github.com/doitian/dotfiles-public/blob/master/src/gtasks.js),
so an agent can use the CLI and the MCP server the same way.

- Google OAuth sign-in, with a Google account allow list stored as a Worker secret.
- OAuth 2.1 for MCP clients: dynamic client registration, Client ID Metadata Documents, PKCE, consent, refresh tokens.
- Google refresh tokens are kept encrypted in the OAuth grant, never in the repo.
- Stateless Streamable HTTP MCP at `/mcp`.

## Tools

| Tool | CLI equivalent | Arguments | Result |
| --- | --- | --- | --- |
| `gtasks_lists` | `gtasks lists --json` | none | `[{ "id", "name" }]` (text); `{ "lists": [...] }` in `structuredContent` |
| `gtasks_list` | `gtasks list --json` | `list`, `cd`, `status`, `search`, `token[]` | `{ "listId", "parent", "tasks" }` |
| `gtasks_add` | `gtasks add --json` | `title`, `notes`, `due`, `parent`, `list` | Google task object |
| `gtasks_edit` | `gtasks edit --json` | `task_id`, `title`, `notes`, `due`, `list` | Google task object |
| `gtasks_move` | `gtasks move --json` | `task_id`, `parent` or `root`, `previous`, `list` | Google task object |
| `gtasks_done` | `gtasks done --json` | `task_id`, `list` | Google task object |
| `gtasks_undone` | `gtasks undone --json` | `task_id`, `list` | Google task object |

The tool suffix is the CLI command name: `gtasks_list` = `gtasks list`. Arguments
and JSON shapes follow the CLI:

- Lists default to `@default`.
- `gtasks_list` returns the same `{ listId, parent, tasks }` envelope as
  `gtasks list --json`; `tasks` is a flat array of Google task objects with IDs
  and parent links.
- `cd` accepts a task ID or a unique task title, preferring an exact title match,
  then a unique substring. Completed tasks are included when matching.
- `status` is `needsAction` or `completed`; `search` is a case-insensitive
  substring in title or notes; `token` takes exact `#tag` or `@context` values.
  Filters combine with AND and apply after `cd`. Only matching tasks are
  returned, without unmatched ancestors.
- `notes: ""` and `due: ""` clear those fields on edit. Omitted edit fields stay
  unchanged.
- `due` accepts `YYYY-MM-DD`, `today`, or `tomorrow`.
- `move` requires exactly one of `parent` or `root: true`; `previous` must be a
  sibling in the destination.
- Mutations return the Google task object, including its ID.

Results carry both a JSON text block and `structuredContent`. The text matches
the CLI's `--json` output. `gtasks_lists` wraps the array in
`{ "lists": [...] }` for `structuredContent` because MCP structured content is
an object.

There is no `delete` tool because the CLI has no `delete` command; use the
`gtasks` TUI for deletion.

## Setup

### 1. Google Cloud

1. In a Google Cloud project, enable the **Google Tasks API**.
2. Configure the OAuth consent screen and add the scope
   `https://www.googleapis.com/auth/tasks`. The server also requests `openid`
   and `email` to identify the account.
3. Create an OAuth client of type **Web application**.
4. Add an authorized redirect URI for every deployment origin you use:
   - Production: `https://YOUR_WORKER_HOST/callback`
   - Local: `http://localhost:8787/callback` (or `http://127.0.0.1:8787/callback` if you use that host)

If the app stays in **Testing** status, Google limits refresh tokens to about
seven days and only test users can sign in. Publish the app for long-lived
tokens.

### 2. Deploy the Worker

```sh
npm install
npx wrangler login
npm run deploy
```

`wrangler.jsonc` pins the `OAUTH_KV` namespace used by this deployment.
If you fork the repo, create your own namespace and replace the `id`:

```sh
npx wrangler kv namespace create OAUTH_KV
```

Set the secrets:

```sh
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put ALLOWED_EMAILS
```

`ALLOWED_EMAILS` accepts entries separated by commas, semicolons, or whitespace:

```text
me@example.com, partner@example.com, *@mycompany.com
```

- `user@example.com` matches that address only.
- `*@example.com` (or `@example.com`) matches that exact domain, not
  `sub.example.com` or `notexample.com`.
- `*` allows any verified Google account.
- An unset or empty allow list denies everyone.
- The allow list is checked again on every `/mcp` request, so removing an entry
  blocks existing sessions immediately. The stored OAuth grant and encrypted
  Google refresh token remain in KV until the grant expires (90 days idle) or is
  revoked.

Optional variables:

| Name | Kind | Purpose |
| --- | --- | --- |
| `TASKS_TIMEZONE` | var | IANA zone used for `today`/`tomorrow` due dates. Defaults to `UTC`. |
| `CONSENT_SECRET` | secret | 32+ characters. Remembers consent per MCP client in a signed, browser-bound cookie. Without it, consent is asked every time. |

Set a plain variable by adding it to `wrangler.jsonc`:

```jsonc
"vars": { "TASKS_TIMEZONE": "Asia/Shanghai" }
```

### 3. Connect an MCP client

Point a remote MCP client at:

```text
https://YOUR_WORKER_HOST/mcp
```

For example, with Claude Code:

```sh
claude mcp add --transport http gtasks https://YOUR_WORKER_HOST/mcp
```

Most remote MCP clients discover OAuth automatically: they register with the
Worker, open the consent page, then send you to Google. After sign-in, the
client receives an MCP access token; the Worker keeps the Google refresh token
inside the encrypted grant.

Both `/mcp` and `/mcp/` are accepted. The server supports the 2026-07-28 MCP
revision and the stateless 2025-era fallback. Legacy `GET`/`DELETE` session operations return `405`; use
Streamable HTTP `POST`.

## Git-connected Workers

When the Worker is connected to this repository through Workers Builds, the Git
build is the source of truth. Do not click **Deploy** in the dashboard code
editor: it deploys the editor contents (often the starter “Hello world”
template) as a new version and replaces the Git-deployed code. Put bindings in
`wrangler.jsonc` and redeploy through Git.

If the live URL returns `Hello world` after a successful build, open the
Worker’s **Deployments** tab and check which version is active. A dashboard or
Quick Edit deployment can sit on top of the Git build.

## Local development

```sh
cp .dev.vars.example .dev.vars
# edit .dev.vars, then add http://localhost:8787/callback to the Google client
npm run dev
```

Connect a client to `http://localhost:8787/mcp`. The OAuth provider accepts
plain HTTP on loopback hosts. `wrangler dev` also serves the landing page at
`/` and discovery metadata at `/.well-known/oauth-protected-resource/mcp`.

Local OAuth state lives in the `.wrangler` directory; remove it to start clean.

## Tests

```sh
npm run check        # TypeScript
npm test             # Bun unit tests
npm run test:worker  # Workerd integration: registration -> consent -> Google stub -> token -> MCP
```

The workerd tests monkey-patch outbound `fetch` to stub Google's token,
userinfo, and Tasks endpoints. They exercise the real `OAuthProvider`, KV,
consent cookies, PKCE, token exchange/refresh, `ctx.props`, the MCP handler, and
negative paths: callback state without its browser cookie or replayed, a
disallowed or unverified Google account, a missing Google refresh token,
unsupported-scope rejection, scope defaulting, allow-list removal for an
existing session, CIMD metadata, and both Google refresh failure branches. Google itself is stubbed, so the
first deploy with real credentials is the first live end-to-end check.

## How it works

- `@cloudflare/workers-oauth-provider` makes the Worker an OAuth 2.1
  authorization server for MCP clients. Clients use dynamic registration or a
  Client ID Metadata Document, plus PKCE; the Worker issues its own access and
  refresh tokens and stores grant props encrypted with a key held by the token.
  Clients that omit `scope` are granted `gtasks`, the server's only scope.
- `/authorize` shows a consent page naming the client and its redirect host,
  then redirects to Google with PKCE and `access_type=offline&prompt=consent`.
- `/callback` exchanges Google's code, reads the verified email from Google's
  userinfo endpoint, checks `ALLOWED_EMAILS`, and completes the grant with
  `{ email, refreshToken }`.
- Google access tokens are refreshed on demand and cached in the isolate,
  keyed by OAuth client and refresh token. A Google `401` evicts that entry and
  retries once.
- `tokenExchangeCallback` refreshes the Google token when an MCP client
  refreshes its token. A definite Google `invalid_grant` revokes the MCP grant so
  the client signs in again; Google outages return `temporarily_unavailable`
  instead of destroying the grant. This means MCP token refreshes depend on
  Google being reachable; clients that treat a 503 as fatal may reconnect.
- The `/mcp` handler requires the `gtasks` scope and rechecks `ALLOWED_EMAILS`
  on every request.
- The MCP handler is stateless and builds one server per request from the
  authenticated props.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `redirect_uri_mismatch` from Google | Add the exact `https://HOST/callback` URI to the Google OAuth client. |
| `This Google account is not allowed` | Add the address (or its domain) to `ALLOWED_EMAILS`, or use a verified Google account. |
| `Server not configured` | Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and a non-empty `ALLOWED_EMAILS`. |
| Re-authorization every ~7 days | The Google app is in Testing status; publish it. |
| MCP calls fail with `invalid_grant` / Google revoked | Remove the app's access in the Google account, then re-add or reconnect the MCP client. |
| `today`/`tomorrow` off by hours | Set `TASKS_TIMEZONE` to your IANA zone. Google stores the date only. |
| 403 `This account is no longer allowed` | The account was removed from `ALLOWED_EMAILS`; reconnect with an allowed account. |