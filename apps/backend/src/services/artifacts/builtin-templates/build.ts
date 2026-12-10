import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  formatBuiltinTemplatesManifest,
  readBuiltinArtifactSkillFromDisk,
  readBuiltinTemplatesFromDisk,
} from "./loader";

const templatesRoot = path.dirname(fileURLToPath(import.meta.url));
const manifestPath = path.join(templatesRoot, "manifest.generated.ts");

export function syncBuiltinArtifactTemplates(): number {
  const templates = readBuiltinTemplatesFromDisk(templatesRoot);
  const skillMarkdown = readBuiltinArtifactSkillFromDisk(templatesRoot);
  writeFileSync(manifestPath, formatBuiltinTemplatesManifest(templates, skillMarkdown), "utf8");
  return templates.length;
}

if (import.meta.main) {
  const count = syncBuiltinArtifactTemplates();
  console.log(`Synced ${count} built-in artifact templates → ${manifestPath}`);
}
