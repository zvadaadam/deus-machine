// Cloudflare Worker for external static HTML artifact sharing.
//
// Serves immutable, self-contained baked HTML snapshots from R2 with strict
// sandbox headers (CSP matching Deus desktop, Permissions-Policy denying all
// hardware APIs, Origin-Agent-Cluster isolation, and noindex).
//
// Endpoints:
//   PUT    /api/shares/:shareId/v/:version  — publish or update a version
//   DELETE /api/shares/:shareId             — unpublish & delete all versions
//   GET    /:shareId                        — serve latest published version
//   GET    /:shareId/v/:version             — serve pinned version (immutable cache)
//   GET    /  (on <shareId>.<WILDCARD_HOST>) — optional per-share subdomain isolation
//   GET    /health                          — health check

import {
  ARTIFACT_SANDBOX_POLICY,
  artifactContentSecurityPolicy,
  artifactPermissionsPolicy,
} from "../../../shared/artifacts/sandbox-policy";

export interface R2ObjectLike {
  text(): Promise<string>;
  body?: ReadableStream | null;
}

export interface R2BucketLike {
  get(key: string): Promise<R2ObjectLike | null>;
  put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
    options?: { httpMetadata?: { contentType?: string } }
  ): Promise<unknown>;
  delete(keys: string | string[]): Promise<unknown>;
}

export interface Env {
  ARTIFACTS: R2BucketLike;
  UPLOAD_TOKEN?: string;
  PUBLIC_BASE_URL?: string;
  WILDCARD_HOST?: string;
  USE_SUBDOMAIN_URLS?: string;
}

interface ShareManifest {
  shareId: string;
  title: string;
  latestVersion: number;
  versions: number[];
  deleteTokenHash: string;
  updatedAtMs: number;
}

const VALID_SHARE_ID = /^[a-z0-9][a-z0-9_-]{3,63}$/i;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

function manifestKey(shareId: string): string {
  return `shares/${shareId}/manifest.json`;
}

function versionKey(shareId: string, version: number): string {
  return `shares/${shareId}/v/${version}.html`;
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function checkBearerAuth(request: Request, env: Env): boolean {
  const expected = env.UPLOAD_TOKEN?.trim();
  // Fail closed if UPLOAD_TOKEN was not configured so an accidental deploy never acts as an open host.
  if (!expected) return false;
  const auth = request.headers.get("Authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return false;
  const supplied = auth.slice("Bearer ".length).trim();
  return constantTimeEqual(supplied, expected);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function htmlResponse(html: string, pinned: boolean): Response {
  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": artifactContentSecurityPolicy(ARTIFACT_SANDBOX_POLICY),
      "Permissions-Policy": artifactPermissionsPolicy(ARTIFACT_SANDBOX_POLICY),
      "Origin-Agent-Cluster": "?1",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex, nofollow",
      "Cache-Control": pinned
        ? "public, max-age=31536000, immutable"
        : "public, max-age=60, must-revalidate",
    },
  });
}

function buildPublicUrl(requestUrl: URL, shareId: string, env: Env): string {
  const wildcardHost = env.WILDCARD_HOST?.trim().toLowerCase();
  if (env.USE_SUBDOMAIN_URLS === "true" && wildcardHost && /^[a-z0-9-]+$/i.test(shareId)) {
    return `https://${shareId.toLowerCase()}.${wildcardHost}`;
  }
  const base = env.PUBLIC_BASE_URL?.trim().replace(/\/+$/, "") || requestUrl.origin;
  return `${base}/${encodeURIComponent(shareId)}`;
}

async function readManifest(bucket: R2BucketLike, shareId: string): Promise<ShareManifest | null> {
  const obj = await bucket.get(manifestKey(shareId));
  if (!obj) return null;
  try {
    return JSON.parse(await obj.text()) as ShareManifest;
  } catch {
    return null;
  }
}

function extractSubdomainShareId(hostname: string, env: Env): string | null {
  const wildcard = env.WILDCARD_HOST?.trim().toLowerCase();
  if (!wildcard) return null;
  const lower = hostname.toLowerCase();
  const suffix = `.${wildcard}`;
  if (!lower.endsWith(suffix)) return null;
  const sub = lower.slice(0, -suffix.length);
  if (!sub || sub.includes(".") || !VALID_SHARE_ID.test(sub)) return null;
  return sub;
}

async function handleUpload(
  request: Request,
  env: Env,
  shareId: string,
  version: number
): Promise<Response> {
  if (!checkBearerAuth(request, env)) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }
  if (!VALID_SHARE_ID.test(shareId) || !Number.isInteger(version) || version < 1) {
    return jsonResponse({ error: "Invalid shareId or version" }, 400);
  }

  let body: { title?: unknown; html?: unknown; deleteToken?: unknown };
  try {
    body = (await request.json()) as { title?: unknown; html?: unknown; deleteToken?: unknown };
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  const html = typeof body.html === "string" ? body.html : "";
  const title = typeof body.title === "string" ? body.title.slice(0, 160) : "Artifact";
  const deleteToken = typeof body.deleteToken === "string" ? body.deleteToken.trim() : "";

  if (!html.trim()) {
    return jsonResponse({ error: "HTML content is required" }, 400);
  }
  const bytes = new TextEncoder().encode(html).byteLength;
  if (bytes > MAX_UPLOAD_BYTES) {
    return jsonResponse({ error: `HTML exceeds max size (${MAX_UPLOAD_BYTES} bytes)` }, 413);
  }
  if (deleteToken.length < 16) {
    return jsonResponse({ error: "deleteToken must be at least 16 characters" }, 400);
  }

  const tokenHash = await sha256Hex(deleteToken);
  const existing = await readManifest(env.ARTIFACTS, shareId);
  if (existing && !constantTimeEqual(existing.deleteTokenHash, tokenHash)) {
    return jsonResponse({ error: "Forbidden: shareId is owned by another token" }, 403);
  }

  const key = versionKey(shareId, version);
  const existingVersionObj = existing?.versions.includes(version)
    ? await env.ARTIFACTS.get(key)
    : null;
  if (existingVersionObj) {
    const existingHtml = await existingVersionObj.text();
    if (existingHtml !== html) {
      return jsonResponse(
        { error: `Conflict: version ${version} is immutable; publish a new version instead.` },
        409
      );
    }
  } else {
    await env.ARTIFACTS.put(key, html, {
      httpMetadata: { contentType: "text/html; charset=utf-8" },
    });
  }

  const versions = Array.from(new Set([...(existing?.versions ?? []), version])).sort(
    (a, b) => a - b
  );
  const manifest: ShareManifest = {
    shareId,
    title,
    latestVersion: Math.max(existing?.latestVersion ?? 0, version),
    versions,
    deleteTokenHash: existing?.deleteTokenHash ?? tokenHash,
    updatedAtMs: Date.now(),
  };

  await env.ARTIFACTS.put(manifestKey(shareId), JSON.stringify(manifest), {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });

  const url = buildPublicUrl(new URL(request.url), shareId, env);
  return jsonResponse({
    shareId,
    url,
    version,
    latestVersion: manifest.latestVersion,
    versions: manifest.versions,
  });
}

async function handleDelete(request: Request, env: Env, shareId: string): Promise<Response> {
  if (!VALID_SHARE_ID.test(shareId)) {
    return jsonResponse({ error: "Invalid shareId" }, 400);
  }
  const existing = await readManifest(env.ARTIFACTS, shareId);
  if (!existing) {
    return jsonResponse({ deleted: false }, 200);
  }

  const suppliedDeleteToken = request.headers.get("X-Deus-Delete-Token")?.trim() ?? "";
  const hasValidDeleteToken =
    suppliedDeleteToken.length > 0 &&
    constantTimeEqual(await sha256Hex(suppliedDeleteToken), existing.deleteTokenHash);
  const hasAdminBearer = Boolean(env.UPLOAD_TOKEN?.trim()) && checkBearerAuth(request, env);

  if (!hasValidDeleteToken && !hasAdminBearer) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }

  const keysToDelete = [
    manifestKey(shareId),
    ...existing.versions.map((v) => versionKey(shareId, v)),
  ];
  await env.ARTIFACTS.delete(keysToDelete);
  return jsonResponse({ deleted: true, shareId });
}

async function handleServe(
  env: Env,
  shareId: string,
  requestedVersion?: number
): Promise<Response> {
  if (!VALID_SHARE_ID.test(shareId)) {
    return new Response("Not found", { status: 404 });
  }
  const manifest = await readManifest(env.ARTIFACTS, shareId);
  if (!manifest) {
    return new Response("Artifact not found or unpublished", { status: 404 });
  }

  const version = requestedVersion ?? manifest.latestVersion;
  if (!manifest.versions.includes(version)) {
    return new Response("Artifact version not found", { status: 404 });
  }

  const obj = await env.ARTIFACTS.get(versionKey(shareId, version));
  if (!obj) {
    return new Response("Artifact content missing", { status: 404 });
  }

  return htmlResponse(await obj.text(), requestedVersion !== undefined);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    if (request.method === "GET" && pathname === "/health") {
      return jsonResponse({ ok: true });
    }

    // Upload API: PUT /api/shares/:shareId/v/:version
    const putMatch = pathname.match(/^\/api\/shares\/([^/]+)\/v\/([0-9]+)$/);
    if (request.method === "PUT" && putMatch) {
      return handleUpload(request, env, decodeURIComponent(putMatch[1]), Number(putMatch[2]));
    }

    // Delete API: DELETE /api/shares/:shareId
    const deleteMatch = pathname.match(/^\/api\/shares\/([^/]+)$/);
    if (request.method === "DELETE" && deleteMatch) {
      return handleDelete(request, env, decodeURIComponent(deleteMatch[1]));
    }

    // Public read (GET / HEAD)
    if (request.method === "GET" || request.method === "HEAD") {
      const rawQueryV = url.searchParams.get("v");
      let queryVersion: number | undefined;
      if (rawQueryV !== null) {
        if (!/^[1-9]\d{0,6}$/.test(rawQueryV)) {
          return new Response("Not found", { status: 404 });
        }
        queryVersion = Number(rawQueryV);
      }

      // Subdomain routing: https://<shareId>.<host>[/v/:version | ?v=:version]
      const subdomainShareId = extractSubdomainShareId(url.hostname, env);
      if (subdomainShareId) {
        if (pathname === "/" || pathname === "") {
          return handleServe(env, subdomainShareId, queryVersion);
        }
        const subVer = pathname.match(/^\/v\/([0-9]+)$/);
        if (subVer) {
          return handleServe(env, subdomainShareId, Number(subVer[1]));
        }
        return new Response("Not found", { status: 404 });
      }

      // Path routing: https://<host>/:shareId[/v/:version | ?v=:version]
      const pinnedMatch = pathname.match(/^\/([^/]+)\/v\/([0-9]+)$/);
      if (pinnedMatch) {
        return handleServe(env, decodeURIComponent(pinnedMatch[1]), Number(pinnedMatch[2]));
      }
      const latestMatch = pathname.match(/^\/([^/]+)\/?$/);
      if (latestMatch) {
        return handleServe(env, decodeURIComponent(latestMatch[1]), queryVersion);
      }
    }

    return new Response("Not found", { status: 404 });
  },
};
