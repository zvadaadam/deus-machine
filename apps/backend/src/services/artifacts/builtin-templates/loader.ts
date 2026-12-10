import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { BuiltinArtifactTemplate } from "../builtin-templates";

/** Folder inside `builtin-templates/` holding the bundled authoring skill (not a template). */
const ARTIFACTS_SKILL_DIR = "artifacts-skill";

/** Display order for core shipped templates; any additional folders sort alphabetically after. */
const BUILTIN_TEMPLATE_ORDER = [
  "diagram",
  "sequence-diagram",
  "performance",
  "ui-prototype",
  "dashboard",
  "comparison",
  "audit",
  "slideshow",
] as const;

interface SkillFrontmatter {
  id?: unknown;
  name?: unknown;
  description?: unknown;
  builtinVersion?: unknown;
}

export function parseSkillDocument(
  raw: string,
  folderName: string
): {
  id: string;
  name: string;
  description: string;
  builtinVersion: number;
  instructions: string;
} {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    throw new Error(
      `Builtin artifact template "${folderName}" SKILL.md is missing YAML frontmatter`
    );
  }
  const frontmatter = (parseYaml(match[1]) ?? {}) as SkillFrontmatter;
  const id = typeof frontmatter.id === "string" ? frontmatter.id.trim() : folderName;
  const name = typeof frontmatter.name === "string" ? frontmatter.name.trim() : id;
  const description =
    typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
  const builtinVersion =
    typeof frontmatter.builtinVersion === "number" && Number.isInteger(frontmatter.builtinVersion)
      ? frontmatter.builtinVersion
      : 1;
  const instructions = match[2].trim();

  if (!id || !description || !instructions) {
    throw new Error(
      `Builtin artifact template "${folderName}" SKILL.md must define id, description, and body instructions`
    );
  }

  return { id, name, description, builtinVersion, instructions };
}

export function readBuiltinArtifactSkillFromDisk(templatesRoot: string): string {
  return readFileSync(path.join(templatesRoot, ARTIFACTS_SKILL_DIR, "SKILL.md"), "utf8").trimEnd();
}

export function readBuiltinTemplatesFromDisk(templatesRoot: string): BuiltinArtifactTemplate[] {
  const dirs = readdirSync(templatesRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== ARTIFACTS_SKILL_DIR)
    .map((entry) => entry.name);

  const orderIndex = new Map<string, number>(
    BUILTIN_TEMPLATE_ORDER.map((name, index) => [name, index])
  );
  dirs.sort((a, b) => {
    const ai = orderIndex.get(a);
    const bi = orderIndex.get(b);
    if (ai !== undefined && bi !== undefined) return ai - bi;
    if (ai !== undefined) return -1;
    if (bi !== undefined) return 1;
    return a.localeCompare(b);
  });

  return dirs.map((folderName) => {
    const dir = path.join(templatesRoot, folderName);
    const skillRaw = readFileSync(path.join(dir, "SKILL.md"), "utf8");
    const html = readFileSync(path.join(dir, "assets", "index.html"), "utf8").trimEnd();
    const meta = parseSkillDocument(skillRaw, folderName);
    return {
      ...meta,
      html,
    };
  });
}

export function formatBuiltinTemplatesManifest(
  templates: readonly BuiltinArtifactTemplate[],
  skillMarkdown: string
): string {
  return [
    "// Auto-generated from apps/backend/src/services/artifacts/builtin-templates/*/SKILL.md + assets/index.html.",
    "// Run `bun apps/backend/src/services/artifacts/builtin-templates/build.ts` after editing a template or skill.",
    'import type { BuiltinArtifactTemplate } from "../builtin-templates";',
    "",
    `export const BUILTIN_ARTIFACT_SKILL_MD = ${JSON.stringify(skillMarkdown)};`,
    "",
    `export const BUILTIN_ARTIFACT_TEMPLATES: readonly BuiltinArtifactTemplate[] = ${JSON.stringify(
      templates,
      null,
      2
    )};`,
    "",
  ].join("\n");
}
