// Request/response header filtering, security headers, and safe WebSocket helpers
// shared across PreviewDO's HTTP and WebSocket bridges.

import type { HeaderTuple } from "../../../shared/types/preview-tunnel";
import { PREVIEW_SECURITY_HEADERS } from "./error-page";

export const PREVIEW_ADMISSION_HEADER = "x-deus-preview-admission";
export const PREVIEW_PORT_HEADER = "x-deus-preview-port";
export const PREVIEW_KEY_HEADER = "x-deus-preview-key";
export const PREVIEW_ORIGIN_HEADER = "x-deus-preview-origin";
export const PREVIEW_PATH_HEADER = "x-deus-preview-path";

const STRIPPED_REQ_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-accept",
  PREVIEW_ADMISSION_HEADER,
  PREVIEW_PORT_HEADER,
  PREVIEW_KEY_HEADER,
  PREVIEW_ORIGIN_HEADER,
  PREVIEW_PATH_HEADER,
]);

const STRIPPED_RES_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** Only referrer policies guaranteed never to leak the preview origin (which carries the capability key). */
const SAFE_REFERRER_POLICIES = new Set(["no-referrer", "same-origin"]);

/**
 * Strip `Domain=` attributes from `Set-Cookie` at the Worker edge so a buggy or
 * modified host can never toss cookies onto parent `.deuspreview.dev` across tenants.
 */
function stripSetCookieDomain(cookie: string): string {
  return cookie.replace(/;\s*domain\s*=\s*[^;]*/gi, "");
}

export function filterRequestHeaders(headers: Headers): HeaderTuple[] {
  const out: HeaderTuple[] = [];
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (
      STRIPPED_REQ_HEADERS.has(lower) ||
      lower.startsWith("cf-") ||
      lower.startsWith("x-forwarded-")
    ) {
      return;
    }
    out.push([key, value]);
  });
  return out;
}

/**
 * Build Worker response headers from Mac-forwarded tuples while enforcing:
 * - No hop-by-hop headers
 * - Host-only `Set-Cookie` (strips any `Domain=` attribute at the edge)
 * - Origin-Agent-Cluster + X-Robots-Tag security headers
 * - Non-leaking Referrer-Policy (`same-origin` by default, preserving `no-referrer` if requested),
 *   so external scripts/images/links never receive the preview origin containing the capability key.
 */
export function buildResponseHeaders(tuples: HeaderTuple[]): Headers {
  const headers = new Headers();
  for (const [name, value] of tuples) {
    const lower = name.toLowerCase();
    if (STRIPPED_RES_HEADERS.has(lower)) continue;
    const safeValue = lower === "set-cookie" ? stripSetCookieDomain(value) : value;
    try {
      headers.append(name, safeValue);
    } catch {
      // Ignore invalid header syntax from eccentric local dev servers.
    }
  }
  // Always enforce preview isolation & non-indexing headers regardless of local server defaults.
  for (const [k, v] of Object.entries(PREVIEW_SECURITY_HEADERS)) {
    headers.set(k, v);
  }
  const existingPolicy = (headers.get("referrer-policy") ?? "").trim().toLowerCase();
  if (!SAFE_REFERRER_POLICIES.has(existingPolicy)) {
    headers.set("Referrer-Policy", "same-origin");
  }
  return headers;
}

export function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  let out = "";
  for (const b of buf) out += b.toString(16).padStart(2, "0");
  return out;
}

export function safeCloseCode(code: number | undefined): number {
  if (code === 1000) return 1000;
  if (typeof code === "number" && code >= 3000 && code <= 4999) return code;
  return 1000;
}

export function safeClose(ws: WebSocket, code = 1000, reason = ""): void {
  try {
    ws.close(safeCloseCode(code), reason.slice(0, 120));
  } catch {
    /* already closed */
  }
}
