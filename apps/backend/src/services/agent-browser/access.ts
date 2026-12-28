// Who gets tabs in Deus's Browser: local chats when the desktop window's link
// is running (port + spawn token). Everywhere else keeps a private headless browser.

import path from "node:path";
import { agentBrowserPath } from "@shared/lib/agent-browser-link";
import { setBrowserLink } from "../../../../agent-server";
import { getDatabase } from "../../lib/database";
import { spawnToken } from "../../lib/parent-stdin";
import { computeWorkspacePath } from "../../middleware/workspace-loader";

let windowBridge: { port: number; token: string } | null = null;

function parsePort(raw: string | undefined): number | null {
  if (!raw || !/^\d+$/.test(raw.trim())) return null;
  const port = Number(raw.trim());
  return port >= 1 && port <= 65535 ? port : null;
}

/** The chat's workspace (and its download folder, if checked out) when it runs locally; null for cloud or missing chats. */
function localChatOf(sessionId: string): { workspaceId: string; downloadDir?: string } | null {
  const row = getDatabase()
    .prepare<
      [string],
      { workspace_id: string; kind: string; slug: string | null; root_path: string | null }
    >(
      `SELECT s.workspace_id, w.kind, w.slug, r.root_path
       FROM sessions s
       JOIN workspaces w ON w.id = s.workspace_id
       LEFT JOIN repositories r ON r.id = w.repository_id
       WHERE s.id = ?`
    )
    .get(sessionId);
  if (!row || row.kind === "cloud") return null;
  const workspacePath = computeWorkspacePath(row);
  return {
    workspaceId: row.workspace_id,
    ...(workspacePath && path.isAbsolute(workspacePath)
      ? { downloadDir: path.join(workspacePath, ".context", "downloads") }
      : {}),
  };
}

/**
 * The signed loopback CDP URL for a chat's tabs in Deus's Browser, or null
 * when it should keep a private headless browser.
 */
export function browserLinkFor(sessionId: string): string | null {
  if (!windowBridge) return null;
  const chat = localChatOf(sessionId);
  if (!chat) return null;
  try {
    return `ws://127.0.0.1:${windowBridge.port}${agentBrowserPath(
      windowBridge.token,
      chat.workspaceId,
      sessionId,
      chat.downloadDir
    )}`;
  } catch {
    return null;
  }
}

/** Register or clear the desktop window's agent-browser bridge. */
export function configureBrowserLink(bridge: { port: number; token: string } | null): void {
  windowBridge = bridge;
  setBrowserLink(bridge ? browserLinkFor : null);
}

/**
 * Wire the desktop window's agent-browser link at backend start when
 * `DEUS_AGENT_BROWSER_PORT` holds a valid port and the spawn token arrives.
 * Without the port (`dev:web`, the npm CLI), leaves the headless default untouched.
 */
export async function initBrowserLink(
  env: NodeJS.ProcessEnv = process.env,
  tokenPromise: Promise<string | null> = spawnToken
): Promise<void> {
  const port = parsePort(env.DEUS_AGENT_BROWSER_PORT);
  if (!port) {
    configureBrowserLink(null);
    return;
  }
  const token = await tokenPromise;
  configureBrowserLink(token ? { port, token } : null);
}

/** Whether this chat's `agent-browser` opens tabs in Deus's Browser. */
export function usesWindowBrowser(sessionId: string): boolean {
  return browserLinkFor(sessionId) !== null;
}
