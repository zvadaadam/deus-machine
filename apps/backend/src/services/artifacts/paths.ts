import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { ARTIFACTS_DIR_SUFFIX } from "@shared/schema";
import { canonicalDatabaseFile } from "../../lib/database";

const memoryArtifactsDir = path.join(tmpdir(), "deus-artifacts-" + randomUUID());

export function artifactsStorageDir(): string {
  const db = canonicalDatabaseFile();
  return db === ":memory:" ? memoryArtifactsDir : db + ARTIFACTS_DIR_SUFFIX;
}
