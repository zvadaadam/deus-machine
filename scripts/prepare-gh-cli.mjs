#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { releaseArchive } from "./runtime/lib/release-archive.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(scriptDir, "..");
const ghContract = JSON.parse(
  readFileSync(join(scriptDir, "runtime", "gh-cli-contract.json"), "utf8")
);
const GH_VERSION = ghContract.ghVersion;
const GH_RELEASE_BASE_URL = `https://github.com/cli/cli/releases/download/v${GH_VERSION}`;
const TARGETS = ghContract.targets.map((target) => ({
  ...target,
  archiveExtension: target.archiveExtension || "zip",
  archiveName: `gh_${GH_VERSION}_${target.archivePlatform}.${target.archiveExtension || "zip"}`,
  archiveRoot: `gh_${GH_VERSION}_${target.archivePlatform}`,
  sha256: target.archiveSha256,
}));
const cacheDir = join(projectRoot, "dist", "cache", "gh", GH_VERSION);
const stagedBinRoot = join(projectRoot, "dist", "runtime", "electron", "bin");

function log(line) {
  console.log(`[gh-cli] ${line}`);
}

function clearMacExtendedAttributes(filePath) {
  if (process.platform !== "darwin") return;

  try {
    execFileSync("xattr", ["-c", filePath], { stdio: ["ignore", "ignore", "ignore"] });
  } catch {
    // Non-fatal: signing/notarization will surface any real packaging issue.
  }
}

function stageGhBinary(target, archivePath) {
  const outputPath = join(stagedBinRoot, target.runtimeKey, "gh");

  const tempDir = mkdtempSync(join(tmpdir(), "deus-gh-"));
  try {
    if (target.archiveExtension === "zip") {
      execFileSync("unzip", ["-q", "-o", archivePath, "-d", tempDir], {
        stdio: ["ignore", "pipe", "pipe"],
      });
    } else if (target.archiveExtension === "tar.gz") {
      execFileSync("tar", ["-xzf", archivePath, "-C", tempDir], {
        stdio: ["ignore", "pipe", "pipe"],
      });
    } else {
      throw new Error(`Unsupported gh archive extension: ${target.archiveExtension}`);
    }

    const sourcePath = join(tempDir, target.archiveRoot, "bin", "gh");
    if (!existsSync(sourcePath)) {
      throw new Error(`Archive ${target.archiveName} did not contain ${target.archiveRoot}/bin/gh`);
    }

    mkdirSync(dirname(outputPath), { recursive: true });
    copyFileSync(sourcePath, outputPath);
    chmodSync(outputPath, 0o755);
    clearMacExtendedAttributes(outputPath);
    log(`Staged ${target.runtimeKey} -> ${outputPath}`);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function main() {
  for (const target of TARGETS) {
    const archive = await releaseArchive(
      `${GH_RELEASE_BASE_URL}/${target.archiveName}`,
      join(cacheDir, target.archiveName),
      target.sha256,
      log
    );
    stageGhBinary(target, archive);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
