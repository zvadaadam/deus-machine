// agent-server/agents/environment/index.ts

export { getShellEnvironment } from "./shell-env";

import { extendCliPath } from "@shared/lib/cli-path";
import { getShellEnvironment } from "./shell-env";
import { mergeProxyExclusions } from "../../../../shared/lib/child-env";

/**
 * Fold the login shell's environment into process.env once at startup —
 * process.env wins on conflicts (same precedence the legacy per-turn env
 * builder used). The engine merges process.env into each subprocess, then
 * the native spawn hook strips backend settings and restores the user's shell
 * values for Node and Bun. Packaged and dev launchers name the folder
 * of bundled tools, which agents and terminals find first on PATH.
 */
export function applyShellEnvironment(): void {
  if (process.env.DEUS_BUNDLED_BIN_DIR) process.env.PATH = extendCliPath(process.env.PATH);
  const shell = getShellEnvironment();
  mergeProxyExclusions(process.env, shell.NO_PROXY, shell.no_proxy);
  for (const [key, value] of Object.entries(shell)) {
    if (key === "PATH" && process.env.PATH) {
      // Union rather than skip: a GUI-launched process has a minimal PATH,
      // and the login shell's entries (homebrew, nvm, …) must still be
      // findable. Current entries keep precedence.
      const current = process.env.PATH.split(":").filter(Boolean);
      const merged = new Set([...current, ...value.split(":").filter(Boolean)]);
      process.env.PATH = [...merged].join(":");
      continue;
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}
