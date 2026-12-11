// backend/src/services/preview/headers.ts
// Pure request & response header rewriting for local dev server previews.
// - Rewrites Host, same-origin Origin & Referer to localhost:<port> (Vite 6+, Next.js Server Actions, Rails/Django CSRF).
// - Preserves duplicate Set-Cookie headers, strips Domain=, adds Secure on HTTPS previews.
// - Rewrites loopback Location redirects back to the preview origin.
// - Relaxes X-Frame-Options and CSP frame-ancestors ONLY to Deus's trusted preview frame origins
//   so Rails/Django/Helmet apps render inside Deus's Web/Mobile preview iframe without allowing
//   arbitrary third-party clickjacking.

import {
  MAX_PREVIEW_HEADER_NAME,
  MAX_PREVIEW_HEADER_VALUE,
  MAX_PREVIEW_HEADERS,
  type HeaderTuple,
} from "@shared/types/preview-tunnel";

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** Trusted Deus web & local-dev origins permitted to frame a local preview inside the Browser panel. */
export const DEUS_FRAME_ANCESTORS =
  "'self' https://deusmachine.ai https://app.deusmachine.ai http://localhost:* http://127.0.0.1:*";

function normalizeOrigin(origin: string): string {
  return origin.replace(/\/+$/, "").toLowerCase();
}

function collectConnectionNominated(headers: Iterable<[string, string]>): Set<string> {
  const nominated = new Set<string>();
  for (const [name, value] of headers) {
    if (name.toLowerCase() !== "connection") continue;
    for (const token of value.split(",")) {
      const trimmed = token.trim().toLowerCase();
      if (trimmed) nominated.add(trimmed);
    }
  }
  return nominated;
}

/** Rewrite browser request headers for localhost:<port>. */
export function rewriteRequestHeaders(
  headers: HeaderTuple[],
  port: number,
  previewOrigin: string
): Record<string, string | string[]> {
  const normalizedPreview = normalizeOrigin(previewOrigin);
  const localOrigin = `http://localhost:${port}`;
  const nominated = collectConnectionNominated(headers);
  const out: Record<string, string | string[]> = {};

  for (const [rawName, rawValue] of headers) {
    const lower = rawName.toLowerCase();
    if (HOP_BY_HOP.has(lower) || nominated.has(lower) || lower === "host") continue;

    let value = rawValue;
    if (lower === "origin" && normalizeOrigin(rawValue) === normalizedPreview) {
      value = localOrigin;
    } else if (lower === "referer") {
      const lowerRef = rawValue.toLowerCase();
      if (lowerRef === normalizedPreview || lowerRef.startsWith(`${normalizedPreview}/`)) {
        value = `${localOrigin}${rawValue.slice(normalizedPreview.length)}`;
      }
    }

    const existing = out[lower];
    if (existing === undefined) out[lower] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else out[lower] = [existing, value];
  }

  out.host = `localhost:${port}`;
  return out;
}

function rewriteSetCookie(cookie: string, isHttps: boolean): string {
  let rewritten = cookie.replace(/;\s*domain\s*=\s*[^;]*/gi, "");
  if (isHttps && !/;\s*secure\b/i.test(rewritten)) {
    rewritten += "; Secure";
  }
  return rewritten;
}

function rewriteLocation(location: string, port: number, previewOrigin: string): string {
  const re = new RegExp(
    `^(?:https?:)?//(?:localhost|127\\.0\\.0\\.1|\\[::1\\]):${port}(?=[/?#]|$)`,
    "i"
  );
  if (!re.test(location)) return location;
  return location.replace(re, previewOrigin.replace(/\/+$/, ""));
}

/**
 * If a Content-Security-Policy header contains a `frame-ancestors` directive (e.g. Rails/Django/Helmet
 * setting `frame-ancestors 'none'` or `'self'`), rewrite ONLY that directive to permit Deus's
 * preview frame origins while preserving every other CSP directive verbatim.
 */
export function rewriteCspFrameAncestors(csp: string): string {
  // CSP headers may contain multiple comma-separated policies; rewrite each policy independently.
  let changed = false;
  const policies = csp.split(",").map((policy) => {
    const directives = policy.split(";");
    let policyChanged = false;
    const rewritten = directives.map((part) => {
      const trimmed = part.trim();
      if (/^frame-ancestors(?:\s|$)/i.test(trimmed)) {
        policyChanged = true;
        changed = true;
        return `frame-ancestors ${DEUS_FRAME_ANCESTORS}`;
      }
      return trimmed;
    });
    return policyChanged ? rewritten.filter(Boolean).join("; ") : policy.trim();
  });
  return changed ? policies.filter(Boolean).join(", ") : csp;
}

/** Rewrite localhost response rawHeaders for the preview subdomain, preserving duplicate Set-Cookie headers. */
export function rewriteResponseHeaders(
  rawHeaders: string[],
  port: number,
  previewOrigin: string
): HeaderTuple[] {
  const isHttps = previewOrigin.toLowerCase().startsWith("https://");
  const pairs: HeaderTuple[] = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    pairs.push([rawHeaders[i]!, rawHeaders[i + 1]!]);
  }
  const nominated = collectConnectionNominated(pairs);
  const out: HeaderTuple[] = [];
  let sawFrameRestriction = false;
  let sawCspFrameAncestors = false;

  const evictOrdinaryHeader = (): boolean => {
    for (let i = out.length - 1; i >= 0; i--) {
      if (out[i]![0].toLowerCase() !== "content-security-policy") {
        out.splice(i, 1);
        return true;
      }
    }
    return false;
  };

  const pushHeader = (name: string, value: string, reserveSlot = false): boolean => {
    if (
      name.length === 0 ||
      name.length > MAX_PREVIEW_HEADER_NAME ||
      value.length > MAX_PREVIEW_HEADER_VALUE
    ) {
      return false;
    }
    if (out.length >= MAX_PREVIEW_HEADERS) {
      if (!reserveSlot) return false;
      if (!evictOrdinaryHeader()) return false;
    }
    out.push([name, value]);
    return true;
  };

  for (const [name, value] of pairs) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower) || nominated.has(lower)) continue;

    if (lower === "x-frame-options") {
      // Replace legacy X-Frame-Options (DENY/SAMEORIGIN) with Deus-scoped CSP frame-ancestors below
      // so the app renders inside Deus's preview panel while remaining protected against 3rd-party framing.
      sawFrameRestriction = true;
      continue;
    }

    if (lower === "content-security-policy") {
      const nextCsp = rewriteCspFrameAncestors(value);
      const hasFrameAncestors = nextCsp !== value;
      const emitted = pushHeader(name, nextCsp, true);
      if (!emitted) {
        throw new Error("Local server response exceeded Content-Security-Policy header limits");
      }
      if (hasFrameAncestors) sawCspFrameAncestors = true;
      continue;
    }

    if (lower === "set-cookie") {
      pushHeader(name, rewriteSetCookie(value, isHttps));
    } else if (lower === "location") {
      pushHeader(name, rewriteLocation(value, port, previewOrigin));
    } else {
      pushHeader(name, value);
    }
  }

  if (sawFrameRestriction && !sawCspFrameAncestors) {
    if (!pushHeader("Content-Security-Policy", `frame-ancestors ${DEUS_FRAME_ANCESTORS}`, true)) {
      throw new Error("Local server response exceeded Content-Security-Policy header limits");
    }
  }

  return out;
}
