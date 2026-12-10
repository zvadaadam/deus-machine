import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  ARTIFACT_DIRECTORY_REGEX,
  compileArtifactSource,
  formatArtifactEmbed,
  type ArtifactComment,
  type ArtifactCommentMark,
  type ArtifactDetail,
  type ArtifactEmbedAspect,
  type ArtifactShareRecord,
  type ArtifactSummary,
  type ArtifactVersionHtml,
  type ArtifactVersionSummary,
  type PublishArtifactResult,
} from "@shared/artifacts";
import { getDatabase } from "../../lib/database";
import { NotFoundError, ValidationError } from "../../lib/errors";
import { loadWorkspace } from "../../middleware/workspace-loader";
import { invalidate } from "../query-engine";
import { artifactsStorageDir } from "./paths";
import { unpublishArtifactShare } from "./share";

export { artifactsStorageDir };

function snapshotFilePath(artifactId: string, version: number): string {
  return path.join(artifactsStorageDir(), `${artifactId}-v${version}.html`);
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

function rowToShare(
  row:
    | {
        artifact_id: string;
        share_id: string;
        share_url: string;
        published_versions_json: string;
        latest_published_version: number;
        visibility: string;
        updated_at_ms: number;
      }
    | undefined
): ArtifactShareRecord | null {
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

async function readOptionalTextFile(filePath: string): Promise<string | null> {
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink()) {
      throw new ValidationError(
        `${path.basename(filePath)} must be a regular file, not a symlink.`
      );
    }
    if (!info.isFile()) {
      throw new ValidationError(`${path.basename(filePath)} must be a regular file.`);
    }
    const buf = await readFile(filePath);
    if (buf.includes(0)) {
      throw new ValidationError(`${path.basename(filePath)} must be valid UTF-8 text.`);
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    if (error instanceof ValidationError) throw error;
    throw new ValidationError(`Could not read ${path.basename(filePath)} as UTF-8 text.`);
  }
}

async function ensureNotSymlinkDir(dirPath: string, label: string): Promise<void> {
  try {
    const info = await lstat(dirPath);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new ValidationError(`${label} must be a folder inside the workspace, not a symlink.`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw error;
  }
}

interface ArtifactMetaFile {
  id: string;
}

async function readMetaId(metaPath: string, directory: string): Promise<string | null> {
  const raw = await readOptionalTextFile(metaPath);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ArtifactMetaFile>;
    if (
      typeof parsed?.id === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(parsed.id)
    ) {
      return parsed.id.toLowerCase();
    }
  } catch {
    // Fall through to validation error
  }
  throw new ValidationError(
    `.context/artifacts/${directory}/.artifact.json must contain \`{ "id": "<uuid>" }\`. Restore it or remove it to publish under a new id.`
  );
}

/**
 * Publishes `.context/artifacts/<directory>/` from a local workspace:
 * - Compiles `index.html` + optional `data.json`, `theme.css`, `tokens.css`
 * - Deduplicates unchanged publishes via SHA-256 digest
 * - Writes `versions/<N>.html` + `.artifact.json` in the workspace AND saves an
 *   archival-safe snapshot beside the SQLite DB so it survives workspace archival
 *   and serves over WS to Desktop, Hosted Web, and Mobile.
 */
const publishLocks = new Map<string, Promise<unknown>>();

/** Serializes artifact publications per workspace so concurrent calls never race on version numbers or snapshots. */
async function withPublishLock<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
  const prev = publishLocks.get(workspaceId) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = prev.then(() => next);
  publishLocks.set(workspaceId, queued);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (publishLocks.get(workspaceId) === queued) {
      publishLocks.delete(workspaceId);
    }
  }
}

export function publishWorkspaceArtifact(params: {
  workspaceId: string;
  directory: string;
  title?: string;
  template?: string;
  templateVersion?: number;
}): Promise<PublishArtifactResult> {
  return withPublishLock(params.workspaceId, () => publishWorkspaceArtifactLocked(params));
}

async function publishWorkspaceArtifactLocked(params: {
  workspaceId: string;
  directory: string;
  title?: string;
  template?: string;
  templateVersion?: number;
}): Promise<PublishArtifactResult> {
  const directory = params.directory.trim();
  if (!ARTIFACT_DIRECTORY_REGEX.test(directory)) {
    throw new ValidationError(
      "`directory` must be a folder name under `.context/artifacts/` using lowercase letters, digits, and hyphens."
    );
  }

  const { workspacePath } = loadWorkspace(params.workspaceId);
  if (!workspacePath) {
    throw new ValidationError("Artifacts can only be published from a local workspace checkout.");
  }

  const contextDir = path.join(workspacePath, ".context");
  const artifactsRoot = path.join(contextDir, "artifacts");
  const targetDir = path.join(artifactsRoot, directory);

  await ensureNotSymlinkDir(contextDir, ".context");
  await ensureNotSymlinkDir(artifactsRoot, ".context/artifacts");

  let targetStat;
  try {
    targetStat = await lstat(targetDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new ValidationError(
        `No .context/artifacts/${directory}/ folder in this workspace. Create it with your page in index.html.`
      );
    }
    throw error;
  }
  if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
    throw new ValidationError(
      `.context/artifacts/${directory} must be a folder inside the workspace, not a symlink.`
    );
  }

  const html = await readOptionalTextFile(path.join(targetDir, "index.html"));
  if (html === null) {
    throw new ValidationError(
      `Missing .context/artifacts/${directory}/index.html. Write your artifact HTML there first.`
    );
  }
  const dataJson = await readOptionalTextFile(path.join(targetDir, "data.json"));
  const themeCss = await readOptionalTextFile(path.join(targetDir, "theme.css"));
  const tokensCss = await readOptionalTextFile(path.join(targetDir, "tokens.css"));

  const compiled = compileArtifactSource({
    directory,
    html,
    titleOverride: params.title,
    dataJson,
    themeCss,
    tokensCss,
  });

  const digest = createHash("sha256").update(compiled.html, "utf8").digest("hex");
  const metaPath = path.join(targetDir, ".artifact.json");
  const metaId = await readMetaId(metaPath, directory);

  const db = getDatabase();
  const existingByDir = db
    .prepare<
      [string, string],
      { id: string; latest_version: number; title: string; embed_aspect: string }
    >("SELECT id, latest_version, title, embed_aspect FROM artifacts WHERE workspace_id = ? AND directory = ?")
    .get(params.workspaceId, directory);

  const existingById =
    !existingByDir && metaId
      ? db
          .prepare<
            [string, string],
            { id: string; latest_version: number; title: string; embed_aspect: string }
          >("SELECT id, latest_version, title, embed_aspect FROM artifacts WHERE id = ? AND workspace_id = ?")
          .get(metaId, params.workspaceId)
      : undefined;

  const existing = existingByDir ?? existingById;
  const artifactId = existing?.id ?? metaId ?? randomUUID();

  // Check if latest version matches digest + title + aspect (idempotent publish).
  if (existing) {
    const latestRow = db
      .prepare<
        [string, number],
        { digest: string; title: string; embed_aspect: string }
      >("SELECT digest, title, embed_aspect FROM artifact_versions WHERE artifact_id = ? AND version = ?")
      .get(artifactId, existing.latest_version);

    if (
      latestRow &&
      latestRow.digest === digest &&
      latestRow.title === compiled.title &&
      latestRow.embed_aspect === compiled.embedAspect
    ) {
      return {
        id: artifactId,
        directory,
        version: existing.latest_version,
        title: compiled.title,
        embedAspect: compiled.embedAspect,
        embed: formatArtifactEmbed(artifactId, existing.latest_version),
        warnings: compiled.warnings,
        unchanged: true,
      };
    }
  }

  const nextVersion = existing ? existing.latest_version + 1 : 1;
  const nowMs = Date.now();

  // Write DB-adjacent archival snapshot first (0o600).
  const storageDir = artifactsStorageDir();
  await mkdir(storageDir, { recursive: true, mode: 0o700 });
  const snapPath = snapshotFilePath(artifactId, nextVersion);
  await writeFile(snapPath, compiled.html, { encoding: "utf8", mode: 0o600 });

  // Also mirror immutable snapshot + .artifact.json in the workspace folder like Conductor.
  const versionsDir = path.join(targetDir, "versions");
  await ensureNotSymlinkDir(versionsDir, `.context/artifacts/${directory}/versions`);
  await mkdir(versionsDir, { recursive: true });
  await writeFile(path.join(versionsDir, `${nextVersion}.html`), compiled.html, "utf8");
  await writeFile(metaPath, JSON.stringify({ id: artifactId }, null, 2) + "\n", "utf8");

  const commit = db.transaction(() => {
    if (existing) {
      db.prepare(
        `UPDATE artifacts
         SET directory = ?, title = ?, latest_version = ?, embed_aspect = ?, updated_at_ms = ?
         WHERE id = ?`
      ).run(directory, compiled.title, nextVersion, compiled.embedAspect, nowMs, artifactId);
    } else {
      db.prepare(
        `INSERT INTO artifacts (id, workspace_id, directory, title, latest_version, embed_aspect, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        artifactId,
        params.workspaceId,
        directory,
        compiled.title,
        nextVersion,
        compiled.embedAspect,
        nowMs,
        nowMs
      );
    }
    db.prepare(
      `INSERT INTO artifact_versions
       (artifact_id, version, title, embed_aspect, digest, size_bytes, template_id, template_version, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      artifactId,
      nextVersion,
      compiled.title,
      compiled.embedAspect,
      digest,
      compiled.sizeBytes,
      params.template ?? null,
      params.templateVersion ?? null,
      nowMs
    );
  });

  try {
    commit();
  } catch (error) {
    await rm(snapPath, { force: true }).catch(() => {});
    throw error;
  }

  invalidate(["artifacts", "artifactDetail"], {
    workspaceIds: [params.workspaceId],
    artifactIds: [artifactId],
  });

  return {
    id: artifactId,
    directory,
    version: nextVersion,
    title: compiled.title,
    embedAspect: compiled.embedAspect,
    embed: formatArtifactEmbed(artifactId, nextVersion),
    warnings: compiled.warnings,
    unchanged: false,
  };
}

export function listWorkspaceArtifacts(workspaceId: string): ArtifactSummary[] {
  const rows = getDatabase()
    .prepare<
      [string],
      {
        id: string;
        workspace_id: string;
        directory: string;
        title: string;
        latest_version: number;
        embed_aspect: string;
        updated_at_ms: number;
        share_url: string | null;
      }
    >(
      `SELECT a.id, a.workspace_id, a.directory, a.title, a.latest_version, a.embed_aspect, a.updated_at_ms,
              s.share_url
       FROM artifacts a
       LEFT JOIN artifact_shares s ON s.artifact_id = a.id
       WHERE a.workspace_id = ?
       ORDER BY a.updated_at_ms DESC`
    )
    .all(workspaceId);

  return rows.map((row) => ({
    id: row.id,
    workspaceId: row.workspace_id,
    directory: row.directory,
    title: row.title,
    latestVersion: row.latest_version,
    embedAspect: row.embed_aspect as ArtifactEmbedAspect,
    publishedAtMs: row.updated_at_ms,
    shareUrl: row.share_url,
  }));
}

export function getArtifactDetail(artifactId: string): ArtifactDetail | null {
  const db = getDatabase();
  const row = db
    .prepare<
      [string],
      {
        id: string;
        workspace_id: string;
        directory: string;
        title: string;
        latest_version: number;
        embed_aspect: string;
      }
    >(
      "SELECT id, workspace_id, directory, title, latest_version, embed_aspect FROM artifacts WHERE id = ?"
    )
    .get(artifactId);

  if (!row) return null;

  const versionRows = db
    .prepare<
      [string],
      {
        version: number;
        title: string;
        embed_aspect: string;
        size_bytes: number;
        template_id: string | null;
        template_version: number | null;
        created_at_ms: number;
      }
    >(
      `SELECT version, title, embed_aspect, size_bytes, template_id, template_version, created_at_ms
       FROM artifact_versions
       WHERE artifact_id = ?
       ORDER BY version DESC`
    )
    .all(artifactId);

  const shareRow = db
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

  const versions: ArtifactVersionSummary[] = versionRows.map((v) => ({
    version: v.version,
    title: v.title,
    embedAspect: v.embed_aspect as ArtifactEmbedAspect,
    sizeBytes: v.size_bytes,
    templateId: v.template_id,
    templateVersion: v.template_version,
    createdAtMs: v.created_at_ms,
  }));

  return {
    id: row.id,
    workspaceId: row.workspace_id,
    directory: row.directory,
    title: row.title,
    latestVersion: row.latest_version,
    embedAspect: row.embed_aspect as ArtifactEmbedAspect,
    versions,
    share: rowToShare(shareRow),
  };
}

export async function readArtifactVersionHtml(
  artifactId: string,
  requestedVersion?: number
): Promise<ArtifactVersionHtml> {
  const db = getDatabase();
  const artifact = db
    .prepare<
      [string],
      { id: string; workspace_id: string; directory: string; latest_version: number }
    >("SELECT id, workspace_id, directory, latest_version FROM artifacts WHERE id = ?")
    .get(artifactId);

  if (!artifact) throw new NotFoundError("Artifact not found");

  const version = requestedVersion ?? artifact.latest_version;
  const ver = db
    .prepare<
      [string, number],
      { title: string; embed_aspect: string; size_bytes: number }
    >("SELECT title, embed_aspect, size_bytes FROM artifact_versions WHERE artifact_id = ? AND version = ?")
    .get(artifactId, version);

  if (!ver) throw new NotFoundError(`Artifact version ${version} not found`);

  const snapPath = snapshotFilePath(artifactId, version);
  let html: string;
  try {
    html = await readFile(snapPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new NotFoundError(`Artifact version ${version} is no longer on disk`);
    }
    throw error;
  }

  return {
    id: artifact.id,
    workspaceId: artifact.workspace_id,
    directory: artifact.directory,
    version,
    title: ver.title,
    embedAspect: ver.embed_aspect as ArtifactEmbedAspect,
    html,
    sizeBytes: ver.size_bytes,
  };
}

export function listArtifactComments(artifactId: string): ArtifactComment[] {
  const rows = getDatabase()
    .prepare<
      [string],
      {
        id: string;
        version: number;
        number: number;
        comment: string | null;
        mark_json: string;
        created_at_ms: number;
      }
    >(
      `SELECT id, version, number, comment, mark_json, created_at_ms
       FROM artifact_comments
       WHERE artifact_id = ?
       ORDER BY version ASC, number ASC`
    )
    .all(artifactId);

  const out: ArtifactComment[] = [];
  for (const row of rows) {
    try {
      const mark = JSON.parse(row.mark_json);
      out.push({
        id: row.id,
        version: row.version,
        number: row.number,
        ...(row.comment !== null ? { comment: row.comment } : {}),
        mark,
        createdAtMs: row.created_at_ms,
      });
    } catch {
      // Skip malformed row
    }
  }
  return out;
}

async function mirrorCommentsToWorkspace(artifactId: string): Promise<void> {
  const row = getDatabase()
    .prepare<
      [string],
      { workspace_id: string; directory: string }
    >("SELECT workspace_id, directory FROM artifacts WHERE id = ?")
    .get(artifactId);
  if (!row) return;
  try {
    const { workspacePath } = loadWorkspace(row.workspace_id);
    if (!workspacePath) return;
    const dir = path.join(workspacePath, ".context", "artifacts", row.directory);
    const info = await lstat(dir);
    if (!info.isDirectory() || info.isSymbolicLink()) return;
    const comments = listArtifactComments(artifactId);
    await writeFile(
      path.join(dir, "comments.json"),
      JSON.stringify({ comments }, null, 2) + "\n",
      "utf8"
    );
  } catch {
    // Non-fatal: workspace may be archived or unavailable
  }
}

export async function addArtifactComment(params: {
  artifactId: string;
  version: number;
  comment?: string;
  mark: ArtifactCommentMark;
}): Promise<{ comment: ArtifactComment; comments: ArtifactComment[] }> {
  const db = getDatabase();
  const exists = db
    .prepare<[string], { id: string }>("SELECT id FROM artifacts WHERE id = ?")
    .get(params.artifactId);
  if (!exists) throw new NotFoundError("Artifact not found");

  const nowMs = Date.now();
  const trimmed = params.comment?.trim();
  const created = db.transaction((): ArtifactComment => {
    const row = db
      .prepare<
        [string, number],
        { next: number }
      >("SELECT COALESCE(MAX(number), 0) + 1 AS next FROM artifact_comments WHERE artifact_id = ? AND version = ?")
      .get(params.artifactId, params.version);
    const nextNumber = row?.next ?? 1;
    const id = randomUUID();
    db.prepare(
      `INSERT INTO artifact_comments
       (id, artifact_id, version, number, comment, mark_json, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      params.artifactId,
      params.version,
      nextNumber,
      trimmed || null,
      JSON.stringify(params.mark),
      nowMs,
      nowMs
    );
    return {
      id,
      version: params.version,
      number: nextNumber,
      ...(trimmed ? { comment: trimmed } : {}),
      mark: params.mark,
      createdAtMs: nowMs,
    };
  })();

  void mirrorCommentsToWorkspace(params.artifactId);
  invalidate(["artifactComments"], { artifactIds: [params.artifactId] });
  return { comment: created, comments: listArtifactComments(params.artifactId) };
}

export async function saveArtifactCommentsForVersion(
  artifactId: string,
  version: number,
  comments: ArtifactComment[]
): Promise<ArtifactComment[]> {
  const db = getDatabase();
  const exists = db
    .prepare<[string], { id: string }>("SELECT id FROM artifacts WHERE id = ?")
    .get(artifactId);
  if (!exists) throw new NotFoundError("Artifact not found");

  const nowMs = Date.now();
  const tx = db.transaction(() => {
    db.prepare("DELETE FROM artifact_comments WHERE artifact_id = ? AND version = ?").run(
      artifactId,
      version
    );
    const insert = db.prepare(
      `INSERT INTO artifact_comments (id, artifact_id, version, number, comment, mark_json, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const item of comments) {
      insert.run(
        item.id,
        artifactId,
        version,
        item.number,
        item.comment ?? null,
        JSON.stringify(item.mark),
        item.createdAtMs ?? nowMs,
        nowMs
      );
    }
  });
  tx();

  void mirrorCommentsToWorkspace(artifactId);
  invalidate(["artifactComments"], { artifactIds: [artifactId] });
  return listArtifactComments(artifactId);
}

export async function removeArtifactComment(
  artifactId: string,
  commentId: string
): Promise<ArtifactComment[]> {
  const db = getDatabase();
  db.prepare("DELETE FROM artifact_comments WHERE artifact_id = ? AND id = ?").run(
    artifactId,
    commentId
  );
  void mirrorCommentsToWorkspace(artifactId);
  invalidate(["artifactComments"], { artifactIds: [artifactId] });
  return listArtifactComments(artifactId);
}

/** Deletes an artifact, its DB rows, archival snapshot blobs, and (if local) its `.context/artifacts/<dir>`. */
export async function deleteWorkspaceArtifact(artifactId: string): Promise<{ deleted: boolean }> {
  const db = getDatabase();
  const row = db
    .prepare<
      [string],
      { id: string; workspace_id: string; directory: string }
    >("SELECT id, workspace_id, directory FROM artifacts WHERE id = ?")
    .get(artifactId);

  if (!row) return { deleted: false };

  // Revoke any remote/local static share before cascading the DB row away so a
  // failed revocation stops deletion and keeps the share retryable.
  await unpublishArtifactShare(artifactId);

  const versions = db
    .prepare<
      [string],
      { version: number }
    >("SELECT version FROM artifact_versions WHERE artifact_id = ?")
    .all(artifactId);

  db.prepare("DELETE FROM artifacts WHERE id = ?").run(artifactId);

  await Promise.all(
    versions.map((v) =>
      rm(snapshotFilePath(artifactId, v.version), { force: true }).catch(() => {})
    )
  );

  // Best-effort cleanup of workspace mirror folder if it still exists and is not a symlink.
  try {
    const { workspacePath } = loadWorkspace(row.workspace_id);
    if (workspacePath && ARTIFACT_DIRECTORY_REGEX.test(row.directory)) {
      const targetDir = path.join(workspacePath, ".context", "artifacts", row.directory);
      const info = await lstat(targetDir).catch(() => null);
      if (info && info.isDirectory() && !info.isSymbolicLink()) {
        await rm(targetDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  } catch {
    // Workspace may already be archived/removed — archival DB cleanup already succeeded.
  }

  invalidate(["artifacts", "artifactDetail", "artifactComments", "artifactShare"], {
    workspaceIds: [row.workspace_id],
    artifactIds: [artifactId],
  });

  return { deleted: true };
}

/** Reclaim snapshot files whose artifact or version was deleted (e.g., workspace/repo deleted). */
export function pruneArtifactSnapshots(): void {
  void (async () => {
    const dir = artifactsStorageDir();
    const entries = await readdir(dir, { withFileTypes: true }).catch(
      (err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return [];
        throw err;
      }
    );
    if (!entries.length) return;
    const exists = getDatabase().prepare(
      "SELECT 1 FROM artifact_versions WHERE artifact_id = ? AND version = ?"
    );
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = /^([0-9a-f-]{36})-v(\d+)\.html$/i.exec(entry.name);
      if (!match) continue;
      if (!exists.get(match[1], Number(match[2]))) {
        await rm(path.join(dir, entry.name), { force: true });
      }
    }

    // Also reclaim local static share files whose share row was deleted.
    const sharesDir = path.join(dir, "shares");
    const shareEntries = await readdir(sharesDir, { withFileTypes: true }).catch(
      (err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return [];
        throw err;
      }
    );
    if (shareEntries.length > 0) {
      const shareExists = getDatabase().prepare("SELECT 1 FROM artifact_shares WHERE share_id = ?");
      for (const entry of shareEntries) {
        if (!entry.isFile()) continue;
        const match = /^([a-z0-9_-]{4,64})-v(\d+)\.html$/i.exec(entry.name);
        if (!match) continue;
        if (!shareExists.get(match[1])) {
          await rm(path.join(sharesDir, entry.name), { force: true });
        }
      }
    }
  })().catch((err) => console.warn("[Artifacts] Could not prune snapshots", err));
}
