// agent-server/agents/environment/shell-env.ts
// Captures the user's login-shell environment so child processes (Claude SDK)
// inherit PATH, NVM, pyenv, etc. without manual configuration.

import { execFileSync } from "child_process";
import { stripVTControlCharacters } from "util";
import { personShell } from "@shared/lib/person-shell";

let shellEnvironment: Record<string, string> | null = null;

const DELIMITER = "_SHELL_ENV_DELIMITER_";

function parseEnv(output: string): Record<string, string> {
  const envSection = output.split(DELIMITER)[1];
  if (!envSection) {
    return {};
  }

  const env: Record<string, string> = {};
  for (const line of stripVTControlCharacters(envSection).split("\n").filter(Boolean)) {
    const separatorIndex = line.indexOf("=");
    if (separatorIndex > 0) {
      const key = line.substring(0, separatorIndex);
      const value = line.substring(separatorIndex + 1);
      env[key] = value;
    }
  }
  return env;
}

const STRIPPED_ENV_KEYS = [
  // A profile can replace the Claude or Codex login a turn runs on, or
  // the GitHub CLI's saved account (a token also blocks `gh auth login`).
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  // Only the launcher's explicit overrides may replace these pinned builds.
  "CLAUDE_CLI_PATH",
  "CODEX_CLI_PATH",
];

/**
 * Lazily captures and returns the user's interactive login-shell environment.
 * Cache the result, including a failure, so starting a harness never retries a hung shell.
 */
export function getShellEnvironment(): Record<string, string> {
  if (shellEnvironment !== null) {
    return shellEnvironment;
  }

  const shell = personShell();
  const command = `echo -n "${DELIMITER}"; env; echo -n "${DELIMITER}"; exit`;

  let output: string;
  try {
    output = execFileSync(shell, ["-ilc", command], {
      encoding: "utf8",
      timeout: 5_000,
      // An interactive shell ignores SIGTERM, so a hung profile must be killed outright.
      killSignal: "SIGKILL",
      stdio: ["pipe", "pipe", "ignore"],
      env: { DISABLE_AUTO_UPDATE: "true" },
    });
  } catch (error) {
    // The error can contain the environment the shell had already printed.
    const { code, signal } = error as { code?: string; signal?: string };
    console.error(
      `Failed to load shell environment (${code ?? signal ?? "error"}), continuing without it`
    );
    shellEnvironment = {};
    return shellEnvironment;
  }

  const env = parseEnv(output);

  for (const key of STRIPPED_ENV_KEYS) {
    if (key in env) {
      console.log(`Stripped ${key} from shell environment`);
      delete env[key];
    }
  }

  console.log(`Loaded ${Object.keys(env).length} environment variables from shell`);

  shellEnvironment = env;
  return env;
}
