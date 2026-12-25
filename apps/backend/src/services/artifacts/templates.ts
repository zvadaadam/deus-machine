import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ARTIFACT_HTML_MAX_BYTES,
  ARTIFACT_TEMPLATE_ID_REGEX,
  type ArtifactTemplateDetail,
  type ArtifactTemplateSummary,
  type ArtifactTemplateVersionInfo,
} from "@shared/artifacts";
import { ARTIFACT_TEMPLATES_SUFFIX } from "@shared/schema";
import { canonicalDatabaseFile } from "../../lib/database";
import { NotFoundError, ValidationError } from "../../lib/errors";
import { invalidate } from "../query-engine";
import {
  BUILTIN_ARTIFACT_SKILL_MD,
  BUILTIN_ARTIFACT_TEMPLATES,
  type BuiltinArtifactTemplate,
} from "./builtin-templates";

const memoryTemplatesDir = path.join(tmpdir(), "deus-artifact-templates-" + randomUUID());

interface StoredTemplateVersion {
  version: number;
  description: string;
  instructions: string;
  html: string;
  createdAtMs: number;
}

interface StoredTemplateRecord {
  id: string;
  source: "builtin" | "custom";
  builtinBaseVersion?: number;
  versions: StoredTemplateVersion[];
  updatedAtMs: number;
}

interface TemplatesManifest {
  disabled: string[];
  overrides: Record<string, StoredTemplateRecord>;
}

function templatesDir(): string {
  const db = canonicalDatabaseFile();
  return db === ":memory:" ? memoryTemplatesDir : db + ARTIFACT_TEMPLATES_SUFFIX;
}

function manifestPath(): string {
  return path.join(templatesDir(), "manifest.json");
}

function exportedHtmlPath(id: string): string {
  return path.join(templatesDir(), "files", `${id}.html`);
}

function bundledSkillPath(): string {
  return path.join(templatesDir(), "SKILL.md");
}

/**
 * Materializes Deus's bundled artifacts authoring `SKILL.md` beside the DB
 * (idempotently) so agents working in ANY user repository can read it directly.
 * The path is the same whether or not the write worked: it is in every turn's
 * instructions, which must not change inside a conversation.
 */
export function ensureArtifactSkillFileSync(): string {
  const target = bundledSkillPath();
  try {
    const desired = `${BUILTIN_ARTIFACT_SKILL_MD}\n`;
    try {
      if (readFileSync(target, "utf8") === desired) return target;
    } catch {
      // Missing or unreadable — write fresh copy below.
    }
    mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, desired, { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    console.warn("[Artifacts] Could not write the authoring guide:", error);
  }
  return target;
}

function findBuiltin(id: string, manifest: TemplatesManifest): BuiltinArtifactTemplate | undefined {
  // A new release may ship an id someone already owns. Their version stays
  // editable and deletable. Removing it reveals the built-in underneath.
  if (manifest.overrides[id]?.source === "custom") return undefined;
  return BUILTIN_ARTIFACT_TEMPLATES.find((t) => t.id === id);
}

function validateTemplateId(id: string): string {
  const clean = id.trim().toLowerCase();
  if (!ARTIFACT_TEMPLATE_ID_REGEX.test(clean)) {
    throw new ValidationError(
      "Template name must use lowercase letters, digits, and hyphens (e.g. `product-spec`)."
    );
  }
  return clean;
}

function parseManifestJson(raw: string): TemplatesManifest {
  const parsed = JSON.parse(raw) as Partial<TemplatesManifest>;
  return {
    disabled: Array.isArray(parsed.disabled)
      ? parsed.disabled.filter((item): item is string => typeof item === "string")
      : [],
    overrides:
      parsed.overrides && typeof parsed.overrides === "object"
        ? (parsed.overrides as Record<string, StoredTemplateRecord>)
        : {},
  };
}

function readManifestSync(): TemplatesManifest {
  try {
    return parseManifestJson(readFileSync(manifestPath(), "utf8"));
  } catch {
    return { disabled: [], overrides: {} };
  }
}

async function loadManifest(): Promise<TemplatesManifest> {
  try {
    return parseManifestJson(await readFile(manifestPath(), "utf8"));
  } catch {
    return { disabled: [], overrides: {} };
  }
}

async function saveManifest(manifest: TemplatesManifest): Promise<void> {
  const dir = templatesDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const target = manifestPath();
  const tempPath = `${target}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tempPath, JSON.stringify(manifest, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  await rename(tempPath, target);
}

async function writeExportedTemplateHtml(id: string, html: string): Promise<string> {
  const filesDir = path.join(templatesDir(), "files");
  await mkdir(filesDir, { recursive: true, mode: 0o700 });
  const filePath = exportedHtmlPath(id);
  await writeFile(filePath, html, { encoding: "utf8", mode: 0o600 });
  return filePath;
}

function buildSummary(
  id: string,
  builtin: BuiltinArtifactTemplate | undefined,
  override: StoredTemplateRecord | undefined,
  disabledSet: Set<string>
): ArtifactTemplateSummary {
  const latest = override?.versions.at(-1);
  const enabled = !disabledSet.has(id);
  const source: "builtin" | "custom" = builtin ? "builtin" : "custom";
  const hasBuiltinUpdate = Boolean(
    builtin &&
    override &&
    override.builtinBaseVersion !== undefined &&
    override.builtinBaseVersion < builtin.builtinVersion
  );

  return {
    id,
    name: id,
    description: latest?.description ?? builtin?.description ?? "",
    source,
    enabled,
    version: latest?.version ?? builtin?.builtinVersion ?? 1,
    builtinVersion: builtin?.builtinVersion ?? null,
    hasBuiltinUpdate,
    hasHistory: Boolean(override && override.versions.length > 0),
    updatedAtMs: override?.updatedAtMs ?? 0,
  };
}

export async function listArtifactTemplates(options?: {
  enabledOnly?: boolean;
}): Promise<ArtifactTemplateSummary[]> {
  const manifest = await loadManifest();
  const disabledSet = new Set(manifest.disabled);
  const ids = new Set<string>([
    ...BUILTIN_ARTIFACT_TEMPLATES.map((t) => t.id),
    ...Object.keys(manifest.overrides),
  ]);

  const items: ArtifactTemplateSummary[] = [];
  for (const id of ids) {
    const builtin = findBuiltin(id, manifest);
    const override = manifest.overrides[id];
    if (!builtin && !override) continue;
    const summary = buildSummary(id, builtin, override, disabledSet);
    if (options?.enabledOnly && !summary.enabled) continue;
    items.push(summary);
  }

  return items.sort((a, b) => a.name.localeCompare(b.name));
}

/** Synchronous best-effort read for turn system-prompt construction (falls back to built-ins). */
export function listArtifactTemplatesSync(options?: {
  enabledOnly?: boolean;
}): ArtifactTemplateSummary[] {
  const manifest = readManifestSync();
  const disabledSet = new Set(manifest.disabled);
  const ids = new Set<string>([
    ...BUILTIN_ARTIFACT_TEMPLATES.map((t) => t.id),
    ...Object.keys(manifest.overrides),
  ]);

  const items: ArtifactTemplateSummary[] = [];
  for (const id of ids) {
    const builtin = findBuiltin(id, manifest);
    const override = manifest.overrides[id];
    if (!builtin && !override) continue;
    const summary = buildSummary(id, builtin, override, disabledSet);
    if (options?.enabledOnly && !summary.enabled) continue;
    items.push(summary);
  }

  return items.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Synchronous best-effort lookup of an enabled artifact template's instructions
 * for expanding `@template` mentions into a turn's system prompt briefing.
 */
export function getEnabledArtifactTemplateBriefSync(
  rawId: string
): { id: string; version: number; description: string; instructions: string } | null {
  const id = rawId.trim().toLowerCase();
  if (!ARTIFACT_TEMPLATE_ID_REGEX.test(id)) return null;

  const manifest = readManifestSync();
  if (manifest.disabled.includes(id)) return null;
  const builtin = findBuiltin(id, manifest);
  const override = manifest.overrides[id];
  if (!builtin && !override) return null;
  const latest = override?.versions.at(-1);
  return {
    id,
    version: latest?.version ?? builtin?.builtinVersion ?? 1,
    description: latest?.description ?? builtin?.description ?? "",
    instructions: latest?.instructions ?? builtin?.instructions ?? "",
  };
}

export async function getArtifactTemplateDetail(
  rawId: string,
  requestedVersion?: number
): Promise<ArtifactTemplateDetail> {
  const id = validateTemplateId(rawId);
  const manifest = await loadManifest();
  const disabledSet = new Set(manifest.disabled);
  const builtin = findBuiltin(id, manifest);
  const override = manifest.overrides[id];

  if (!builtin && !override) {
    throw new NotFoundError(`Artifact template "${id}" not found.`);
  }

  const summary = buildSummary(id, builtin, override, disabledSet);
  let description = builtin?.description ?? "";
  let instructions = builtin?.instructions ?? "";
  let html = builtin?.html ?? "";
  let version = summary.version;

  const versions: ArtifactTemplateVersionInfo[] = [];
  if (override && override.versions.length > 0) {
    for (const v of override.versions) {
      versions.push({
        version: v.version,
        description: v.description,
        createdAtMs: v.createdAtMs,
      });
    }
    const chosen =
      requestedVersion !== undefined
        ? override.versions.find((v) => v.version === requestedVersion)
        : override.versions.at(-1);
    if (!chosen) {
      throw new NotFoundError(`Version ${requestedVersion} of template "${id}" not found.`);
    }
    description = chosen.description;
    instructions = chosen.instructions;
    html = chosen.html;
    version = chosen.version;
  } else if (builtin) {
    if (requestedVersion !== undefined && requestedVersion !== builtin.builtinVersion) {
      throw new NotFoundError(`Version ${requestedVersion} of template "${id}" not found.`);
    }
    versions.push({
      version: builtin.builtinVersion,
      description: builtin.description,
      createdAtMs: 0,
    });
  }

  const htmlPath = await writeExportedTemplateHtml(id, html);

  return {
    ...summary,
    description,
    version,
    instructions,
    html,
    htmlPath,
    versions: [...versions].reverse(),
  };
}

export async function setArtifactTemplateEnabled(
  rawId: string,
  enabled: boolean
): Promise<ArtifactTemplateSummary> {
  const id = validateTemplateId(rawId);
  const manifest = await loadManifest();
  const builtin = findBuiltin(id, manifest);
  const override = manifest.overrides[id];
  if (!builtin && !override) {
    throw new NotFoundError(`Artifact template "${id}" not found.`);
  }

  const disabledSet = new Set(manifest.disabled);
  if (enabled) disabledSet.delete(id);
  else disabledSet.add(id);

  manifest.disabled = [...disabledSet];
  await saveManifest(manifest);
  invalidate(["artifactTemplates"]);

  return buildSummary(id, builtin, override, disabledSet);
}

export async function saveArtifactTemplate(params: {
  id: string;
  description: string;
  instructions: string;
  html: string;
}): Promise<ArtifactTemplateSummary> {
  const id = validateTemplateId(params.id);
  const description = params.description.trim();
  const instructions = params.instructions.trim();
  const html = params.html;

  if (!description) throw new ValidationError("Template description is required.");
  if (!html || !html.trim()) throw new ValidationError("Template HTML must not be empty.");
  if (new TextEncoder().encode(html).byteLength > ARTIFACT_HTML_MAX_BYTES) {
    throw new ValidationError("Template HTML must be at most 8 MB.");
  }

  const manifest = await loadManifest();
  const builtin = findBuiltin(id, manifest);
  const existing = manifest.overrides[id];
  const nowMs = Date.now();

  const latest = existing?.versions.at(-1);
  if (
    latest &&
    latest.description === description &&
    latest.instructions === instructions &&
    latest.html === html
  ) {
    return buildSummary(id, builtin, existing, new Set(manifest.disabled));
  }

  const prevVersion = latest?.version ?? builtin?.builtinVersion ?? 0;
  const nextVersion = prevVersion + 1;
  const nextEntry: StoredTemplateVersion = {
    version: nextVersion,
    description,
    instructions,
    html,
    createdAtMs: nowMs,
  };

  const versions = existing
    ? [...existing.versions, nextEntry]
    : builtin
      ? [
          {
            version: builtin.builtinVersion,
            description: builtin.description,
            instructions: builtin.instructions,
            html: builtin.html,
            createdAtMs: nowMs - 1,
          },
          nextEntry,
        ]
      : [nextEntry];

  manifest.overrides[id] = {
    id,
    source: builtin ? "builtin" : "custom",
    ...(builtin ? { builtinBaseVersion: builtin.builtinVersion } : {}),
    versions,
    updatedAtMs: nowMs,
  };

  await saveManifest(manifest);
  await writeExportedTemplateHtml(id, html);
  invalidate(["artifactTemplates"]);

  return buildSummary(id, builtin, manifest.overrides[id], new Set(manifest.disabled));
}

export async function duplicateArtifactTemplate(
  rawSourceId: string,
  rawNewId: string
): Promise<ArtifactTemplateSummary> {
  const source = await getArtifactTemplateDetail(rawSourceId);
  const newId = validateTemplateId(rawNewId);
  const manifest = await loadManifest();
  if (findBuiltin(newId, manifest) || manifest.overrides[newId]) {
    throw new ValidationError(`Template "${newId}" already exists.`);
  }
  return saveArtifactTemplate({
    id: newId,
    description: source.description,
    instructions: source.instructions,
    html: source.html,
  });
}

export async function restoreArtifactTemplateVersion(
  rawId: string,
  version: number
): Promise<ArtifactTemplateSummary> {
  const detail = await getArtifactTemplateDetail(rawId, version);
  return saveArtifactTemplate({
    id: detail.id,
    description: detail.description,
    instructions: detail.instructions,
    html: detail.html,
  });
}

export async function resetArtifactTemplateToBuiltin(
  rawId: string
): Promise<ArtifactTemplateSummary> {
  const id = validateTemplateId(rawId);
  const manifest = await loadManifest();
  const builtin = findBuiltin(id, manifest);
  if (!builtin) {
    throw new ValidationError(`"${id}" is not a built-in template.`);
  }
  delete manifest.overrides[id];
  await saveManifest(manifest);
  await writeExportedTemplateHtml(id, builtin.html);
  invalidate(["artifactTemplates"]);
  return buildSummary(id, builtin, undefined, new Set(manifest.disabled));
}

export async function deleteArtifactTemplate(rawId: string): Promise<{ deleted: boolean }> {
  const id = validateTemplateId(rawId);
  const manifest = await loadManifest();
  if (findBuiltin(id, manifest)) {
    throw new ValidationError(
      "Built-in templates can't be deleted. Disable them in Settings → Artifacts instead."
    );
  }
  const existed = Boolean(manifest.overrides[id]);
  delete manifest.overrides[id];
  manifest.disabled = manifest.disabled.filter((item) => item !== id);
  await saveManifest(manifest);
  await rm(exportedHtmlPath(id), { force: true }).catch(() => {});
  invalidate(["artifactTemplates"]);
  return { deleted: existed };
}
