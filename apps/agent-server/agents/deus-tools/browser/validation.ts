// Argument validation and CLI flag-injection guards for agent-browser tools.

export const SUPPORTED_BROWSER_DEVICES = [
  "iPhone 15",
  "iPhone 16",
  "iPhone 16 Pro",
  "iPhone 17",
  "iPad",
  "iPad Pro",
  "Pixel 9",
  "Galaxy S25",
] as const;

/**
 * Per-verb allowlist of flags permitted inside `BrowserBatchActions`.
 * Any token starting with `-` is rejected unless explicitly listed for that verb.
 * Global/connection/escape flags (`--cdp`, `--auto-connect`, `--profile`, etc.)
 * are never allowed on any verb.
 */
const ALLOWED_BATCH_FLAGS_BY_VERB: Readonly<Record<string, ReadonlySet<string>>> = {
  click: new Set(["--button", "--modifiers", "--human"]),
  dblclick: new Set(["--button", "--modifiers", "--human"]),
  fill: new Set(),
  type: new Set(),
  press: new Set(),
  hover: new Set(),
  select: new Set(["--by"]),
  scroll: new Set(),
  scrollintoview: new Set(),
  wait: new Set([
    "--text",
    "-t",
    "--url",
    "-u",
    "--load",
    "-l",
    "--fn",
    "-f",
    "--state",
    "--timeout",
  ]),
  check: new Set(),
  uncheck: new Set(),
  focus: new Set(),
  tap: new Set(),
  drag: new Set(["--human"]),
  keydown: new Set(),
  keyup: new Set(),
  mouse: new Set(["--duration", "--steps", "--human", "--seed"]),
  back: new Set(),
  forward: new Set(),
  reload: new Set(),
  open: new Set(),
  goto: new Set(),
  navigate: new Set(),
  pushstate: new Set(),
};

/** Commands permitted inside BrowserBatchActions. */
export const ALLOWED_BATCH_COMMANDS: ReadonlySet<string> = new Set(
  Object.keys(ALLOWED_BATCH_FLAGS_BY_VERB)
);

/**
 * Reject positional arguments starting with `-` so user/model-supplied values
 * (`url`, `ref`, `selector`, `key`, `filter`) can never be interpreted as CLI
 * flags by agent-browser.
 */
export function rejectLeadingDash(value: string, label: string): string | null {
  if (value.startsWith("-")) {
    return `Invalid ${label}: value cannot start with "-".`;
  }
  return null;
}

/** Validate a batch action list before handing it to agent-browser. Returns an error message or null. */
export function validateBatchActions(actions: string[][]): string | null {
  if (actions.length === 0) {
    return "Provide at least one action in 'actions'.";
  }
  for (let i = 0; i < actions.length; i++) {
    const action = actions[i];
    if (!Array.isArray(action) || action.length === 0 || !action[0]?.trim()) {
      return `Action ${i + 1} must be a non-empty command array.`;
    }
    const verb = action[0].trim();
    const allowedFlags = ALLOWED_BATCH_FLAGS_BY_VERB[verb];
    if (!allowedFlags) {
      return (
        `Action ${i + 1} uses disallowed command "${verb}". ` +
        `Allowed batch commands: ${[...ALLOWED_BATCH_COMMANDS].join(", ")}.`
      );
    }
    for (let j = 1; j < action.length; j++) {
      const arg = action[j];
      if (!arg.startsWith("-")) continue;
      // Allow negative numeric deltas for `mouse` / `scroll` (e.g. "-200", "-10.5").
      if ((verb === "mouse" || verb === "scroll") && /^-\d+(?:\.\d+)?$/.test(arg)) continue;
      const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
      if (!allowedFlags.has(flagName)) {
        return `Action ${i + 1} uses disallowed flag "${flagName}" for "${verb}".`;
      }
    }
  }
  return null;
}

/** Normalize and validate an HTTP(S) URL safe to open in the person's Browser tab. */
export function normalizeShowUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith("-")) return null;
  let candidate = trimmed;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    const isLocal = /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(\/|$)/i.test(candidate);
    if (isLocal) {
      candidate = `http://${candidate}`;
    } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:(?!\d+(\/|$))/.test(candidate)) {
      return null;
    } else {
      candidate = `https://${candidate}`;
    }
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.href;
  } catch {
    return null;
  }
}
