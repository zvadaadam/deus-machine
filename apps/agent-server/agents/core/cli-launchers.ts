// Offer ready CLIs last on PATH. Run each at its real path so it finds
// its sibling files without exposing the rest of its folder to the shell.
import { lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { CLI_TOOLS } from "@zvada/agent-server/core";
import { shellArg } from "@shared/lib/cli-path";
import { getRegistry } from "./engine";

export async function cliLaunchers(dataDir: string) {
  const bin = join(dataDir, "cli-launchers");
  try {
    if (bin.includes(delimiter)) throw new Error(`Cannot put ${bin} on PATH`);
    await mkdir(bin, { recursive: true, mode: 0o700 });
    const dir = await lstat(bin);
    if (!dir.isDirectory() || dir.uid !== process.getuid?.() || dir.mode & 0o077)
      throw new Error(`Expected a private launcher directory at ${bin}`);
    const path = process.env.PATH ? process.env.PATH.split(delimiter) : [];
    process.env.PATH = [...path.filter((dir) => dir !== bin), bin].join(delimiter);
  } catch (error) {
    console.warn("[AgentService] No CLI launchers:", error);
    return;
  }

  async function refresh() {
    for (const tool of CLI_TOOLS) {
      const file = join(bin, tool);
      try {
        const cli = await getRegistry().provisioner?.status(tool);
        if (cli?.state !== "ready") {
          await rm(file, { force: true });
          continue;
        }
        const tmp = `${file}.tmp`;
        const env = "export DISABLE_AUTOUPDATER=1 AGY_CLI_DISABLE_AUTO_UPDATE=true";
        const script = `#!/bin/sh\n${env}\nexec ${shellArg(resolve(cli.path))} "$@"\n`;
        await writeFile(tmp, script, { mode: 0o755 });
        await rename(tmp, file);
      } catch (error) {
        console.warn(`[AgentService] Could not update the ${tool} launcher:`, error);
      }
    }
  }

  // Two installs can finish together. Read their status in write order.
  let pending = Promise.resolve();
  return () => (pending = pending.then(refresh));
}
