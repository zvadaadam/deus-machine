// Branded preview error responses.
// Intentionally uses 404 or 503 (never 502) so Cloudflare's edge doesn't replace
// the response with a generic Cloudflare 502 page.

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export const PREVIEW_SECURITY_HEADERS: Record<string, string> = {
  "Origin-Agent-Cluster": "?1",
  "X-Robots-Tag": "noindex, nofollow",
};

export function previewErrorResponse(args: {
  request: Request;
  status: 400 | 404 | 413 | 429 | 431 | 503 | 504;
  title: string;
  detail: string;
}): Response {
  const accept = args.request.headers.get("accept") ?? "";
  const wantsHtml = accept.includes("text/html") || accept.includes("*/*") || accept === "";
  const isHead = args.request.method === "HEAD";
  const baseHeaders: Record<string, string> = {
    ...PREVIEW_SECURITY_HEADERS,
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Deus-Preview-Error": String(args.status),
  };

  if (!wantsHtml) {
    return new Response(
      isHead ? null : JSON.stringify({ error: args.title, detail: args.detail }),
      {
        status: args.status,
        headers: { ...baseHeaders, "Content-Type": "application/json; charset=utf-8" },
      }
    );
  }

  if (isHead) {
    return new Response(null, {
      status: args.status,
      headers: { ...baseHeaders, "Content-Type": "text/html; charset=utf-8" },
    });
  }

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta name="robots" content="noindex,nofollow" />
<title>${escapeHtml(args.title)} · Deus Preview</title>
<style>
  :root { color-scheme: light dark; --bg: #fafafa; --card: #ffffff; --fg: #111113; --muted: #666670; --border: #e6e6ea; --btn-bg: #111113; --btn-fg: #ffffff; }
  @media (prefers-color-scheme: dark) { :root { --bg: #0c0c0e; --card: #141418; --fg: #f4f4f6; --muted: #9898a6; --border: #26262e; --btn-bg: #f4f4f6; --btn-fg: #0c0c0e; } }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { min-height: 100dvh; display: grid; place-items: center; padding: 24px; background: var(--bg); color: var(--fg); font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif; }
  .card { width: 100%; max-width: 392px; padding: 28px 24px; border-radius: 16px; border: 1px solid var(--border); background: var(--card); text-align: center; }
  .mark { width: 40px; height: 40px; margin: 0 auto 16px; border-radius: 10px; background: var(--btn-bg); color: var(--btn-fg); display: grid; place-items: center; font-weight: 700; font-size: 16px; }
  h1 { font-size: 18px; font-weight: 600; letter-spacing: -0.01em; margin-bottom: 8px; }
  p { color: var(--muted); font-size: 13.5px; line-height: 1.55; margin-bottom: 20px; }
  button { height: 38px; padding: 0 18px; border-radius: 10px; border: 0; background: var(--btn-bg); color: var(--btn-fg); font: 500 13.5px/1 inherit; cursor: pointer; }
  button:hover { opacity: 0.9; }
</style>
</head>
<body>
  <main class="card">
    <div class="mark">D</div>
    <h1>${escapeHtml(args.title)}</h1>
    <p>${escapeHtml(args.detail)}</p>
    <button type="button" onclick="location.reload()">Try again</button>
  </main>
</body>
</html>`;

  return new Response(html, {
    status: args.status,
    headers: { ...baseHeaders, "Content-Type": "text/html; charset=utf-8" },
  });
}
