import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  ARTIFACT_HTML_MAX_BYTES,
  bakeStaticArtifactHtml,
  fallbackArtifactTheme,
  type ArtifactColorScheme,
  type ArtifactShareRecord,
} from "@shared/artifacts";
import { getDatabase } from "../../lib/database";
import { NotFoundError, ValidationError } from "../../lib/errors";
import { invalidate } from "../query-engine";
import { artifactsStorageDir } from "./paths";

export function getArtifactShare(artifactId: string): ArtifactShareRecord | null {
  const row = getDatabase()
    .prepare<
      [string],
      {
        artifact_id: string;
        share_id: string;
        share_url: string;
        published_versions_json: string;
        latest_published_version: number;
        visibility: string;
        updated_at_ms: number;
      }
    >(
      `SELECT artifact_id, share_id, share_url, published_versions_json, latest_published_version, visibility, updated_at_ms
       FROM artifact_shares WHERE artifact_id = ?`
    )
    .get(artifactId);

  if (!row) return null;
  return {
    artifactId: row.artifact_id,
    shareId: row.share_id,
    shareUrl: row.share_url,
    visibility: "link",
    publishedVersions: parseVersionsJson(row.published_versions_json),
    latestPublishedVersion: row.latest_published_version,
    updatedAtMs: row.updated_at_ms,
  };
}

const SHARE_TIMEOUT_MS = 20_000;
const shareLocks = new Map<string, Promise<unknown>>();

/** Serializes share publish/unpublish operations per artifact to prevent concurrent share ID races. */
async function withArtifactShareLock<T>(artifactId: string, fn: () => Promise<T>): Promise<T> {
  const prev = shareLocks.get(artifactId) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = prev.then(() => next);
  shareLocks.set(artifactId, queued);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (shareLocks.get(artifactId) === queued) {
      shareLocks.delete(artifactId);
    }
  }
}

function localSharesDir(): string {
  return path.join(artifactsStorageDir(), "shares");
}

function localShareFile(shareId: string, version: number): string {
  return path.join(localSharesDir(), `${shareId}-v${version}.html`);
}

function configuredExternalShareUrl(): string | null {
  const raw = process.env.DEUS_ARTIFACT_SHARE_URL?.trim();
  if (!raw) return null;
  return raw.replace(/\/+$/, "");
}

function configuredExternalShareToken(): string | null {
  return process.env.DEUS_ARTIFACT_SHARE_TOKEN?.trim() || null;
}

let activeLocalPort: number | null = null;

export function setArtifactShareLocalPort(port: number): void {
  activeLocalPort = port;
}

function localBackendBaseUrl(): string {
  const port = activeLocalPort ?? (process.env.PORT || process.env.DEUS_BACKEND_PORT || "3001");
  return `http://127.0.0.1:${port}`;
}

function mintShareId(directory: string, title: string): string {
  // Human-readable, DNS-label-safe kebab slug + 8-char random hex suffix (32+ bits of entropy).
  const rawSlug = (directory || title || "artifact")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  const suffix = randomBytes(5).toString("hex"); // 10 lowercase hex chars (40 bits)
  return rawSlug ? `${rawSlug}-${suffix}` : `artifact-${suffix}`;
}

function parseVersionsJson(raw: string): number[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is number => typeof v === "number" && Number.isInteger(v) && v > 0);
  } catch {
    return [];
  }
}

/**
 * Publishes a baked static artifact HTML snapshot to either:
 * 1. The external Cloudflare static share worker (`DEUS_ARTIFACT_SHARE_URL`), OR
 * 2. The backend's built-in sandboxed static share endpoint (`/s/:shareId`) when
 *    running locally without an external share worker configured.
 *
 * Republishing a newer version keeps the exact same URL and updates what it serves.
 */
export function shareArtifactVersion(params: {
  artifactId: string;
  version: number;
  title: string;
  html?: string;
  colorScheme?: ArtifactColorScheme;
}): Promise<ArtifactShareRecord> {
  return withArtifactShareLock(params.artifactId, () => shareArtifactVersionLocked(params));
}

async function shareArtifactVersionLocked(params: {
  artifactId: string;
  version: number;
  title: string;
  html?: string;
  colorScheme?: ArtifactColorScheme;
}): Promise<ArtifactShareRecord> {
  const db = getDatabase();
  const artifact = db
    .prepare<
      [string],
      { id: string; workspace_id: string; directory: string }
    >("SELECT id, workspace_id, directory FROM artifacts WHERE id = ?")
    .get(params.artifactId);
  if (!artifact) throw new NotFoundError("Artifact not found");

  const existing = db
    .prepare<
      [string],
      {
        share_id: string;
        share_url: string;
        delete_token: string | null;
        published_versions_json: string;
        latest_published_version: number;
      }
    >(
      `SELECT share_id, share_url, delete_token, published_versions_json, latest_published_version
       FROM artifact_shares WHERE artifact_id = ?`
    )
    .get(params.artifactId);

  let publishedVersions = existing ? parseVersionsJson(existing.published_versions_json) : [];
  // Short-circuit if this exact version is already published (prevents redundant
  // mobile uploads and 409 immutable conflicts from differing device themes).
  if (existing && publishedVersions.includes(params.version)) {
    return getArtifactShare(params.artifactId)!;
  }

  let htmlToPublish = params.html;
  if (!htmlToPublish) {
    const snapPath = path.join(
      artifactsStorageDir(),
      `${params.artifactId}-v${params.version}.html`
    );
    let rawHtml: string;
    try {
      rawHtml = await readFile(snapPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw new NotFoundError(`Artifact version ${params.version} is not available on disk`);
      }
      throw error;
    }
    htmlToPublish = bakeStaticArtifactHtml({
      html: rawHtml,
      theme: fallbackArtifactTheme(params.colorScheme ?? "dark"),
    });
  }

  if (!htmlToPublish.trim()) throw new ValidationError("Artifact HTML is empty.");
  if (Buffer.byteLength(htmlToPublish, "utf8") > ARTIFACT_HTML_MAX_BYTES + 2 * 1024 * 1024) {
    throw new ValidationError("Baked artifact HTML exceeds the maximum shareable size.");
  }

  const shareId = existing?.share_id ?? mintShareId(artifact.directory, params.title);
  let deleteToken = existing?.delete_token ?? randomBytes(24).toString("base64url");
  let shareUrl: string;
  if (!publishedVersions.includes(params.version)) {
    publishedVersions = [...publishedVersions, params.version].sort((a, b) => a - b);
  }
  const latestPublishedVersion = Math.max(existing?.latest_published_version ?? 0, params.version);

  const externalBase = configuredExternalShareUrl();
  if (externalBase) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SHARE_TIMEOUT_MS);
    try {
      const token = configuredExternalShareToken();
      const response = await fetch(
        `${externalBase}/api/shares/${encodeURIComponent(shareId)}/v/${params.version}`,
        {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({
            title: params.title,
            html: htmlToPublish,
            deleteToken,
          }),
          signal: controller.signal,
        }
      );
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(
          `Share service returned ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`
        );
      }
      const body = (await response.json()) as {
        url?: string;
        deleteToken?: string;
        versions?: number[];
      };
      shareUrl = body.url || `${externalBase}/${shareId}`;
      if (body.deleteToken) deleteToken = body.deleteToken;
      if (Array.isArray(body.versions) && body.versions.length > 0) {
        publishedVersions = body.versions;
      }
    } finally {
      clearTimeout(timer);
    }
  } else {
    // Built-in local static share fallback (sandboxed HTTP response at /s/:shareId)
    await mkdir(localSharesDir(), { recursive: true, mode: 0o700 });
    await writeFile(localShareFile(shareId, params.version), htmlToPublish, {
      encoding: "utf8",
      mode: 0o600,
    });
    shareUrl = `${localBackendBaseUrl()}/s/${shareId}`;
  }

  const nowMs = Date.now();
  db.prepare(
    `INSERT INTO artifact_shares
     (artifact_id, share_id, share_url, delete_token, published_versions_json, latest_published_version, visibility, updated_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, 'link', ?)
     ON CONFLICT(artifact_id) DO UPDATE SET
       share_url = excluded.share_url,
       delete_token = excluded.delete_token,
       published_versions_json = excluded.published_versions_json,
       latest_published_version = excluded.latest_published_version,
       updated_at_ms = excluded.updated_at_ms`
  ).run(
    params.artifactId,
    shareId,
    shareUrl,
    deleteToken,
    JSON.stringify(publishedVersions),
    latestPublishedVersion,
    nowMs
  );

  invalidate(["artifacts", "artifactDetail", "artifactShare"], {
    workspaceIds: [artifact.workspace_id],
    artifactIds: [params.artifactId],
  });

  return getArtifactShare(params.artifactId)!;
}

export function unpublishArtifactShare(artifactId: string): Promise<{ unpublished: boolean }> {
  return withArtifactShareLock(artifactId, () => unpublishArtifactShareLocked(artifactId));
}

async function unpublishArtifactShareLocked(artifactId: string): Promise<{ unpublished: boolean }> {
  const db = getDatabase();
  const row = db
    .prepare<
      [string],
      {
        share_id: string;
        share_url: string;
        delete_token: string | null;
        published_versions_json: string;
        workspace_id: string;
      }
    >(
      `SELECT s.share_id, s.share_url, s.delete_token, s.published_versions_json, a.workspace_id
       FROM artifact_shares s
       JOIN artifacts a ON a.id = s.artifact_id
       WHERE s.artifact_id = ?`
    )
    .get(artifactId);

  if (!row) return { unpublished: false };

  const externalBase = configuredExternalShareUrl();
  const isLoopbackShare = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\//i.test(
    row.share_url
  );
  if (externalBase && !isLoopbackShare) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SHARE_TIMEOUT_MS);
    try {
      const token = configuredExternalShareToken();
      const response = await fetch(
        `${externalBase}/api/shares/${encodeURIComponent(row.share_id)}`,
        {
          method: "DELETE",
          headers: {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...(row.delete_token ? { "X-Deus-Delete-Token": row.delete_token } : {}),
          },
          signal: controller.signal,
        }
      );
      if (!response.ok && response.status !== 404) {
        const detail = await response.text().catch(() => "");
        throw new Error(
          `Could not revoke shared artifact (${response.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`
        );
      }
    } finally {
      clearTimeout(timer);
    }
  } else {
    const versions = parseVersionsJson(row.published_versions_json);
    await Promise.all(
      versions.map((v) => rm(localShareFile(row.share_id, v), { force: true }).catch(() => {}))
    );
  }

  db.prepare("DELETE FROM artifact_shares WHERE artifact_id = ?").run(artifactId);

  invalidate(["artifacts", "artifactDetail", "artifactShare"], {
    workspaceIds: [row.workspace_id],
    artifactIds: [artifactId],
  });

  return { unpublished: true };
}

/** Reads a locally shared static HTML artifact for the built-in `/s/:shareId` route. */
export async function readLocalSharedArtifactHtml(
  shareId: string,
  requestedVersion?: number
): Promise<{ html: string; version: number } | null> {
  if (!/^[a-z0-9_-]{4,64}$/i.test(shareId)) return null;
  const row = getDatabase()
    .prepare<
      [string],
      { latest_published_version: number; published_versions_json: string }
    >("SELECT latest_published_version, published_versions_json FROM artifact_shares WHERE share_id = ?")
    .get(shareId);
  if (!row) return null;

  const versions = parseVersionsJson(row.published_versions_json);
  const version = requestedVersion ?? row.latest_published_version;
  if (!versions.includes(version)) return null;

  try {
    const html = await readFile(localShareFile(shareId, version), "utf8");
    return { html, version };
  } catch {
    return null;
  }
}
