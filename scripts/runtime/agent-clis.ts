import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { get } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { releaseArchive } from "./lib/release-archive.mjs";
import { AGENT_BROWSER_PLATFORM_PACKAGES } from "../../shared/lib/agent-browser-platform";
import { resolveRuntimeStagePaths } from "../../shared/runtime";
import { readLockedPackage, verifyIntegrity } from "./lib/locked-package.cjs";

type LockedPackage = ReturnType<typeof readLockedPackage>;

const runtimeDir = path.dirname(fileURLToPath(import.meta.url));
const defaultProjectRoot = path.resolve(runtimeDir, "../..");

type BundledRuntimeKey = "darwin-arm64" | "darwin-x64" | "linux-x64";

interface AgentCliTarget {
  runtimeKey: BundledRuntimeKey;
  agentBrowserPackage: (typeof AGENT_BROWSER_PLATFORM_PACKAGES)[BundledRuntimeKey]["pkg"];
  agentBrowserEntry: (typeof AGENT_BROWSER_PLATFORM_PACKAGES)[BundledRuntimeKey]["entry"];
}

export interface PrepareAgentCliOptions {
  log?: (line: string) => void;
  projectRoot?: string;
  runtimeKeys?: readonly AgentCliTarget["runtimeKey"][];
}

export const AGENT_CLI_TARGETS: readonly AgentCliTarget[] = (
  ["darwin-arm64", "darwin-x64", "linux-x64"] as const
).map((runtimeKey) => ({
  runtimeKey,
  agentBrowserPackage: AGENT_BROWSER_PLATFORM_PACKAGES[runtimeKey].pkg,
  agentBrowserEntry: AGENT_BROWSER_PLATFORM_PACKAGES[runtimeKey].entry,
}));

function relativeFromProjectRoot(projectRoot: string, targetPath: string): string {
  return path.relative(projectRoot, targetPath).split(path.sep).join("/");
}

export function stagedBinDir(projectRoot: string, runtimeKey: BundledRuntimeKey): string {
  return path.join(resolveRuntimeStagePaths(projectRoot).electron.root, "bin", runtimeKey);
}

function nodeModulesPackagePath(projectRoot: string, packageName: string): string {
  const [scope, name] = packageName.split("/");
  if (!scope || !name) {
    return path.join(projectRoot, "node_modules", packageName);
  }
  return path.join(projectRoot, "node_modules", scope, name);
}

function fetchBuffer(url: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    get(url, (response) => {
      if (
        response.statusCode &&
        response.statusCode >= 300 &&
        response.statusCode < 400 &&
        response.headers.location
      ) {
        response.resume();
        fetchBuffer(response.headers.location).then(resolve, reject);
        return;
      }

      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`GET ${url} failed with HTTP ${response.statusCode}`));
        return;
      }

      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve(Buffer.concat(chunks)));
    }).on("error", reject);
  });
}

async function extractPackageArtifact(
  lockedPackage: LockedPackage,
  log: (line: string) => void
): Promise<{ packageRoot: string; cleanup: () => void; sourceDescription: string }> {
  log(`Downloading ${lockedPackage.packageName}@${lockedPackage.version}`);
  const tarball = await fetchBuffer(lockedPackage.url);
  verifyIntegrity(tarball, lockedPackage);

  const tempRoot = mkdtempSync(path.join(tmpdir(), "deus-agent-cli-"));
  const tarballPath = path.join(tempRoot, "package.tgz");
  writeFileSync(tarballPath, tarball);
  execFileSync("tar", ["-xzf", tarballPath, "-C", tempRoot], { stdio: "pipe" });

  return {
    packageRoot: path.join(tempRoot, "package"),
    cleanup: () => rmSync(tempRoot, { recursive: true, force: true }),
    sourceDescription: lockedPackage.url,
  };
}

async function resolvePackageRoot(
  projectRoot: string,
  lockedPackage: LockedPackage,
  expectedEntry: string,
  log: (line: string) => void
): Promise<{ packageRoot: string; cleanup: () => void; sourceDescription: string }> {
  const installedPackageRoot = nodeModulesPackagePath(projectRoot, lockedPackage.lockKey);
  if (existsSync(path.join(installedPackageRoot, expectedEntry))) {
    return {
      packageRoot: installedPackageRoot,
      cleanup: () => undefined,
      sourceDescription: relativeFromProjectRoot(projectRoot, installedPackageRoot),
    };
  }

  return extractPackageArtifact(lockedPackage, log);
}

function copyExecutable(source: string, destination: string): void {
  if (!existsSync(source)) {
    throw new Error(`Missing source executable: ${source}`);
  }
  mkdirSync(path.dirname(destination), { recursive: true });
  rmSync(destination, { force: true });
  try {
    linkSync(source, destination);
  } catch {
    cpSync(source, destination);
  }
  chmodSync(destination, 0o755);
}

const RIPGREP_VERSION = "15.2.0";
const RIPGREP = {
  "darwin-arm64": {
    target: "aarch64-apple-darwin",
    sha256: "3750b2e93f37e0c692657da574d7019a101c0084da05a790c83fd335bad973e4",
  },
  "darwin-x64": {
    target: "x86_64-apple-darwin",
    sha256: "af7825fcc69a2afc7a7aea55fc9af90e26421d8f20fe59df32e233c0b8a231c1",
  },
  "linux-x64": {
    target: "x86_64-unknown-linux-musl",
    sha256: "33e15bcf1624b25cdd2a55813a47a2f95dbe126268203e76aa6a585d1e7b149c",
  },
};

async function stageRipgrep(
  projectRoot: string,
  runtimeKey: BundledRuntimeKey,
  log: (line: string) => void
) {
  const { target, sha256 } = RIPGREP[runtimeKey];
  const name = `ripgrep-${RIPGREP_VERSION}-${target}`;
  const archive = await releaseArchive(
    `https://github.com/BurntSushi/ripgrep/releases/download/${RIPGREP_VERSION}/${name}.tar.gz`,
    path.join(projectRoot, "dist", "cache", "rg", `${name}.tar.gz`),
    sha256,
    log
  );
  const bin = stagedBinDir(projectRoot, runtimeKey);
  execFileSync("tar", ["-xzf", archive, "-C", bin, "--strip-components=1", `${name}/rg`]);
}

/**
 * Locked launcher for `agent-browser`.
 *
 * Outside a Deus agent turn (`DEUS_AGENT_BROWSER_SESSION` unset), forwards
 * straight to the bundled native binary (`agent-browser-bin`).
 *
 * Inside a Deus agent turn, strips any caller-supplied `AGENT_BROWSER_*`
 * overrides, locks `AGENT_BROWSER_SESSION` and `AGENT_BROWSER_CONFIG` to the
 * Deus-managed values, and rejects flags/subcommands that could attach to the
 * person's Chrome, read host browser profiles, load extensions/files, or
 * affect other chats' sessions.
 */
export const AGENT_BROWSER_LAUNCHER = `#!/bin/sh
set -eu
here=$(dirname "$0")
bin="$here/agent-browser-bin"

if [ -n "\${DEUS_AGENT_BROWSER_SESSION:-}" ]; then
  for var in $(env | awk -F= '/^AGENT_BROWSER_[A-Za-z0-9_]+=/ { print $1 }'); do
    unset "$var"
  done

  export AGENT_BROWSER_SESSION="$DEUS_AGENT_BROWSER_SESSION"
  if [ -n "\${DEUS_AGENT_BROWSER_CONFIG:-}" ]; then
    export AGENT_BROWSER_CONFIG="$DEUS_AGENT_BROWSER_CONFIG"
  fi
  export AGENT_BROWSER_IDLE_TIMEOUT_MS="\${DEUS_AGENT_BROWSER_IDLE_TIMEOUT_MS:-900000}"
  export AGENT_BROWSER_NO_VERSION_CHECK="1"
  if [ "\${DEUS_AGENT_BROWSER_HEADED:-}" = "1" ]; then
    export AGENT_BROWSER_HEADED="1"
  fi

  end_opts=0
  skip_next=0
  pos1=""
  pos2=""
  for arg in "$@"; do
    if [ "$skip_next" -eq 1 ]; then
      skip_next=0
      continue
    fi
    if [ "$end_opts" -eq 0 ]; then
      if [ "$arg" = "--" ]; then
        end_opts=1
        continue
      fi
      case "$arg" in
        --cdp|--cdp=*|--cdp-headers|--cdp-headers=*|--auto-connect|--auto-connect=*|--profile|--profile=*)
          echo "agent-browser: '$arg' is not allowed in a managed Deus session." >&2
          exit 2
          ;;
        -p|--provider|--provider=*|--allow-file-access|--allow-file-access=*)
          echo "agent-browser: '$arg' is not allowed in a managed Deus session." >&2
          exit 2
          ;;
        --executable-path|--executable-path=*|--extension|--extension=*|--user-data-dir|--user-data-dir=*)
          echo "agent-browser: '$arg' is not allowed in a managed Deus session." >&2
          exit 2
          ;;
        --config|--config=*|--session|--session=*|--session-name|--session-name=*|--namespace|--namespace=*)
          echo "agent-browser: '$arg' is not allowed in a managed Deus session." >&2
          exit 2
          ;;
        --args|--args=*|--proxy|--proxy=*|--proxy-bypass|--proxy-bypass=*|--idle-timeout|--idle-timeout=*)
          echo "agent-browser: '$arg' is not allowed in a managed Deus session." >&2
          exit 2
          ;;
        --plugin|--plugin=*|--plugins|--plugins=*|--restore|--restore=*|--restore-*|--pin-tab|--pin-tab=*|--all)
          echo "agent-browser: '$arg' is not allowed in a managed Deus session." >&2
          exit 2
          ;;
        --headed|--headed=*)
          if [ "\${DEUS_AGENT_BROWSER_HEADED:-}" != "1" ]; then
            echo "agent-browser: '$arg' is not allowed in a managed Deus session." >&2
            exit 2
          fi
          continue
          ;;
      esac
      if [ -z "$pos1" ]; then
        case "$arg" in
          --headers|--user-agent|--download-path|--max-output|--color-scheme|--screenshot-dir|--screenshot-quality|--screenshot-format|--input-mode|--device|--engine|--ca-cert|--init-script|--enable|--allowed-domains|--capture|--action-policy|--confirm-actions|--model|--state|--hide-scrollbars)
            skip_next=1
            continue
            ;;
          --headers=*|--user-agent=*|--download-path=*|--max-output=*|--color-scheme=*|--screenshot-dir=*|--screenshot-quality=*|--screenshot-format=*|--input-mode=*|--device=*|--engine=*|--ca-cert=*|--init-script=*|--enable=*|--allowed-domains=*|--capture=*|--action-policy=*|--confirm-actions=*|--model=*|--state=*|--hide-scrollbars=*)
            continue
            ;;
          --json|--debug|--annotate|--content-boundaries|--ignore-https-errors|--no-ca-cert|--use-system-ca|--webgpu|--no-webmcp|--no-auto-connect|--no-pin-tab|--no-auto-dialog|--relaunch|--version|-V|--help|-h|-v|--verbose|-q|--quiet)
            continue
            ;;
          -*)
            echo "agent-browser: leading option '$arg' is not allowed in a managed Deus session." >&2
            exit 2
            ;;
        esac
      else
        case "$arg" in
          -*)
            continue
            ;;
        esac
      fi
    fi
    if [ -z "$pos1" ]; then
      pos1="$arg"
    elif [ -z "$pos2" ]; then
      pos2="$arg"
    fi
  done

  case "$pos1" in
    batch|connect|profiles|dashboard|plugin)
      echo "agent-browser: '$pos1' is not allowed in a managed Deus session." >&2
      exit 2
      ;;
    session)
      if [ "$pos2" = "list" ]; then
        echo "agent-browser: 'session list' is not allowed in a managed Deus session." >&2
        exit 2
      fi
      ;;
  esac
fi

exec "$bin" "$@"
`;

/**
 * agent-device is JavaScript: its package goes in `agent-device-package/` and
 * `agent-device` is a launcher that runs it with the runtime Deus ships beside
 * it (`deus-runtime` behaving as Bun), or with `bun` in a checkout's staged
 * folder, which has no runtime.
 */
const AGENT_DEVICE_LAUNCHER = `#!/bin/sh
here=$(dirname "$0")
cli="$here/agent-device-package/bin/agent-device.mjs"
if [ -x "$here/deus-runtime" ]; then
  BUN_BE_BUN=1 exec "$here/deus-runtime" "$cli" "$@"
fi
exec bun "$cli" "$@"
`;

async function stageAgentDevice(
  projectRoot: string,
  targetDir: string,
  log: (line: string) => void
) {
  const locked = readLockedPackage(projectRoot, "agent-device");
  const source = await resolvePackageRoot(projectRoot, locked, "bin/agent-device.mjs", log);
  try {
    const packageDir = path.join(targetDir, "agent-device-package");
    rmSync(packageDir, { recursive: true, force: true });
    cpSync(source.packageRoot, packageDir, { recursive: true });
    const launcher = path.join(targetDir, "agent-device");
    writeFileSync(launcher, AGENT_DEVICE_LAUNCHER);
    chmodSync(launcher, 0o755);
    return `${locked.version} staged from ${source.sourceDescription}`;
  } finally {
    source.cleanup();
  }
}

/** Stage the tools available to agents and terminals on PATH. */
export async function prepareAgentClis(options: PrepareAgentCliOptions = {}): Promise<void> {
  const log = options.log ?? console.log;
  const projectRoot = options.projectRoot ?? defaultProjectRoot;
  const runtimeKeys = options.runtimeKeys ? new Set(options.runtimeKeys) : null;

  for (const target of AGENT_CLI_TARGETS) {
    if (runtimeKeys && !runtimeKeys.has(target.runtimeKey)) continue;

    const targetDir = stagedBinDir(projectRoot, target.runtimeKey);
    mkdirSync(targetDir, { recursive: true });
    // A dev checkout reuses this folder. Drop stale agents and the rg alias into Codex.
    for (const name of ["claude", "codex", "codex-runtime", "rg"]) {
      rmSync(path.join(targetDir, name), { recursive: true, force: true });
    }
    await stageRipgrep(projectRoot, target.runtimeKey, log);

    const lockedAgentBrowser = readLockedPackage(projectRoot, target.agentBrowserPackage);
    const agentBrowserPackage = await resolvePackageRoot(
      projectRoot,
      lockedAgentBrowser,
      target.agentBrowserEntry,
      log
    );
    try {
      copyExecutable(
        path.join(agentBrowserPackage.packageRoot, target.agentBrowserEntry),
        path.join(targetDir, "agent-browser-bin")
      );
      const launcher = path.join(targetDir, "agent-browser");
      // Unlink first so incremental staging never truncates a hard-linked native binary.
      rmSync(launcher, { force: true });
      writeFileSync(launcher, AGENT_BROWSER_LAUNCHER);
      chmodSync(launcher, 0o755);
      log(
        `✓ ${target.runtimeKey}/agent-browser staged from ${agentBrowserPackage.sourceDescription}`
      );
    } finally {
      agentBrowserPackage.cleanup();
    }

    log(
      `✓ ${target.runtimeKey}/agent-device ${await stageAgentDevice(projectRoot, targetDir, log)}`
    );
  }
}
