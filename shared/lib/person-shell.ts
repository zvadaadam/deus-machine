/** The shell the person uses: what a terminal runs, and whose profile an agent's environment is read from. */
export function personShell(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  return env.SHELL || (platform === "darwin" ? "/bin/zsh" : "/bin/bash");
}
