/**
 * Single source of truth for agent-browser's per-platform native CLI packages.
 * Used by both runtime staging (`scripts/runtime/agent-clis.ts`) and dev
 * binary resolution (`apps/agent-server/agents/deus-tools/agent-browser-client.ts`).
 */

export interface AgentBrowserPlatformPackage {
  pkg:
    | "@agent-browser/cli-darwin-arm64"
    | "@agent-browser/cli-darwin-x64"
    | "@agent-browser/cli-linux-x64-gnu"
    | "@agent-browser/cli-linux-arm64-gnu"
    | "@agent-browser/cli-win32-x64-msvc";
  entry: "bin/agent-browser" | "bin/agent-browser.exe";
}

export const AGENT_BROWSER_PLATFORM_PACKAGES = {
  "darwin-arm64": { pkg: "@agent-browser/cli-darwin-arm64", entry: "bin/agent-browser" },
  "darwin-x64": { pkg: "@agent-browser/cli-darwin-x64", entry: "bin/agent-browser" },
  "linux-x64": { pkg: "@agent-browser/cli-linux-x64-gnu", entry: "bin/agent-browser" },
  "linux-arm64": { pkg: "@agent-browser/cli-linux-arm64-gnu", entry: "bin/agent-browser" },
  "win32-x64": { pkg: "@agent-browser/cli-win32-x64-msvc", entry: "bin/agent-browser.exe" },
} as const satisfies Record<string, AgentBrowserPlatformPackage>;

export type AgentBrowserPlatformKey = keyof typeof AGENT_BROWSER_PLATFORM_PACKAGES;
