const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, character => ESCAPES[character] ?? character);
}

export function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; --fg: #1f2328; --muted: #59636e; --bg: #ffffff; --card: #f6f8fa; --line: #d1d9e0; --accent: #1f6feb; }
  @media (prefers-color-scheme: dark) { :root { --fg: #e6edf3; --muted: #9198a1; --bg: #0d1117; --card: #151b23; --line: #3d444d; --accent: #4493f8; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { max-width: 42rem; margin: 0 auto; padding: 5vh 1.25rem; }
  h1 { font-size: 1.7rem; line-height: 1.2; margin: 0 0 1rem; }
  p, ul { margin: 0 0 1rem; }
  ul { padding-left: 1.25rem; }
  code { background: var(--card); border: 1px solid var(--line); border-radius: 6px; padding: .15rem .35rem; overflow-wrap: anywhere; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 1.25rem; margin: 1.25rem 0; }
  .muted { color: var(--muted); }
  .warning { border-left: 3px solid #d29922; padding-left: .75rem; }
  button { font: inherit; border-radius: 8px; padding: .6rem 1.1rem; border: 1px solid var(--accent); background: var(--accent); color: #fff; cursor: pointer; }
  button.secondary { background: transparent; color: var(--fg); border-color: var(--line); }
  form { display: flex; gap: .75rem; flex-wrap: wrap; margin-top: 1.25rem; }
</style>
</head>
<body>
<main>${body}</main>
</body>
</html>`;
}

export function errorPage(title: string, detail: string, status = 400): Response {
  return new Response(
    page(
      title,
      `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p><p class="muted">You can close this tab.</p>`,
    ),
    { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  );
}