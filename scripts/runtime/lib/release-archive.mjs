// Cache a GitHub release archive for runtime staging.
// Check the pinned digest on every use, including a cached copy.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";

export async function download(url) {
  const response = await fetch(url, { headers: { "User-Agent": "deus-runtime-build" } });
  if (!response.ok) {
    throw new Error(`Failed to download ${url}: ${response.status} ${response.statusText}`);
  }

  return Buffer.from(await response.arrayBuffer());
}

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function releaseArchive(url, destination, sha256, log) {
  if (existsSync(destination) && digest(readFileSync(destination)) === sha256) return destination;

  log(`Downloading ${basename(destination)}`);
  const response = await fetch(url, { headers: { "User-Agent": "deus-runtime-build" } });
  if (!response.ok) {
    throw new Error(`Failed to download ${url}: ${response.status} ${response.statusText}`);
  }

  const bytes = Buffer.from(await response.arrayBuffer());
  const actual = digest(bytes);
  if (actual !== sha256) {
    throw new Error(`Checksum mismatch for ${url}: expected ${sha256}, got ${actual}`);
  }
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, bytes);
  return destination;
}
