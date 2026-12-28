/**
 * The address of a chat's tabs on the desktop's agent-browser link. The desktop
 * and the backend it started share the spawn token, so the backend can write a
 * chat's address without asking, and the desktop can tell whose it is.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { isAbsolute } from "node:path";

const ID = /^[A-Za-z0-9_-]{1,128}$/;

function validDownloadDir(dir: string): boolean {
  return isAbsolute(dir) && !/[\0\r\n]/.test(dir);
}

function sign(
  secret: string,
  workspaceId: string,
  sessionId: string,
  downloadDir?: string
): string {
  const input =
    downloadDir !== undefined
      ? `agent-browser\n${workspaceId}\n${sessionId}\n${downloadDir}`
      : `agent-browser\n${workspaceId}\n${sessionId}`;
  return createHmac("sha256", secret).update(input).digest("base64url");
}

export function agentBrowserPath(
  secret: string,
  workspaceId: string,
  sessionId: string,
  downloadDir?: string
): string {
  if (!ID.test(workspaceId) || !ID.test(sessionId)) throw new Error("Not a workspace and chat id.");
  if (downloadDir !== undefined && !validDownloadDir(downloadDir)) {
    throw new Error("Not an absolute download path.");
  }
  const base = `/${workspaceId}/${sessionId}/${sign(secret, workspaceId, sessionId, downloadDir)}`;
  return downloadDir !== undefined ? `${base}?downloads=${encodeURIComponent(downloadDir)}` : base;
}

/** The chat a path names, or null when it is not one this token signed. */
export function chatOfBrowserPath(
  secret: string,
  path: string
): { workspaceId: string; sessionId: string; downloadDir?: string } | null {
  const queryIndex = path.indexOf("?");
  const pathname = queryIndex === -1 ? path : path.slice(0, queryIndex);
  const [root, workspaceId = "", sessionId = "", signature = "", ...rest] = pathname.split("/");
  if (root !== "" || rest.length > 0 || !ID.test(workspaceId) || !ID.test(sessionId)) return null;
  let downloadDir: string | undefined;
  if (queryIndex !== -1) {
    const query = path.slice(queryIndex + 1);
    if (!query.startsWith("downloads=") || query.includes("&")) return null;
    try {
      downloadDir = decodeURIComponent(query.slice("downloads=".length));
    } catch {
      return null;
    }
    if (!validDownloadDir(downloadDir)) return null;
  }
  const expected = Buffer.from(sign(secret, workspaceId, sessionId, downloadDir));
  const given = Buffer.from(signature);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  return downloadDir !== undefined
    ? { workspaceId, sessionId, downloadDir }
    : { workspaceId, sessionId };
}
