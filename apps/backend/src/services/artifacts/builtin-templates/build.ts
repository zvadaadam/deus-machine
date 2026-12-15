import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { format, resolveConfig } from "prettier";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  formatBuiltinTemplatesManifest,
  readBuiltinArtifactSkillFromDisk,
  readBuiltinTemplatesFromDisk,
} from "./loader";

const templatesRoot = path.dirname(fileURLToPath(import.meta.url));
const manifestPath = path.join(templatesRoot, "manifest.generated.ts");

export async function syncBuiltinArtifactTemplates(): Promise<number> {
  const templates = readBuiltinTemplatesFromDisk(templatesRoot);
  const skillMarkdown = readBuiltinArtifactSkillFromDisk(templatesRoot);
  const source = formatBuiltinTemplatesManifest(templates, skillMarkdown);
  const output = await format(source, {
    ...(await resolveConfig(manifestPath)),
    filepath: manifestPath,
  });
  if (!existsSync(manifestPath) || readFileSync(manifestPath, "utf8") !== output) {
    writeFileSync(manifestPath, output, "utf8");
  }
  return templates.length;
}

if (import.meta.main) {
  const count = await syncBuiltinArtifactTemplates();
  console.log(`Synced ${count} built-in artifact templates → ${manifestPath}`);
}
