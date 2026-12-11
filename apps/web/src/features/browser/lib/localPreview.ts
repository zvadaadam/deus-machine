/**
 * Pure helpers for remote localhost previews (relayed web & mobile).
 *
 * Mirrors `cloudPreview.ts`, without any host template: the Mac's backend
 * mints and confirms a stable per-port capability preview origin via
 * `api.openLocalPreview({ port })`, and we safely rebase any chat/BrowserShow
 * path onto that origin.
 */

import type { LocalServer } from "@shared/types";
import { normalizePreviewPort } from "./cloudPreview";

export { normalizePreviewPort };

/** Common dev-server ports offered as one-tap fallbacks when no server is detected yet. */
export const LOCAL_PREVIEW_QUICK_PORTS = [3000, 5173, 8080] as const;

/**
 * Safely combine a granted preview origin (`https://<port>-<machine>-<key>.deuspreview.dev`)
 * with a chat path/query/fragment (`rest`, e.g. `/pricing?plan=pro#faq`).
 *
 * Appends onto `new URL(baseUrl).origin` so a malicious `//evil.com/x` path
 * cannot hijack the origin.
 */
export function resolveLocalPreviewUrl(
  baseUrl: string | null | undefined,
  rest?: string
): string | null {
  if (!baseUrl) return null;
  let origin: string;
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    origin = parsed.origin;
  } catch {
    return null;
  }
  if (!rest || rest === "/") return origin;
  const normalizedRest = rest.startsWith("/") ? rest : `/${rest}`;
  // Prevent protocol-relative hijacking (`//evil.com`) by collapsing leading slashes.
  const safePath = normalizedRest.startsWith("//")
    ? `/${normalizedRest.replace(/^\/+/, "")}`
    : normalizedRest;
  try {
    const combined = new URL(`${origin}${safePath}`);
    return combined.origin === origin ? combined.href : null;
  } catch {
    return null;
  }
}

export interface PartitionedLocalServers {
  /** Dev servers whose process `cwd` matches this workspace's directory. */
  workspace: LocalServer[];
  /** Other detected dev servers running elsewhere on this computer. */
  other: LocalServer[];
}

/**
 * Split detected local servers into those belonging to `workspaceId` first
 * and those running elsewhere on the same computer, sorted cleanly by port.
 */
export function partitionLocalServers(
  servers: readonly LocalServer[],
  workspaceId: string | null | undefined
): PartitionedLocalServers {
  const workspace: LocalServer[] = [];
  const other: LocalServer[] = [];
  for (const server of servers) {
    if (workspaceId && server.workspaceId === workspaceId) {
      workspace.push(server);
    } else {
      other.push(server);
    }
  }
  workspace.sort((a, b) => a.port - b.port);
  other.sort((a, b) => a.port - b.port);
  return { workspace, other };
}

/** Format a friendly localhost label (e.g. `localhost:5173/pricing`) for the preview toolbar. */
export function formatLocalPreviewAddress(port: number, rest?: string): string {
  const path = rest && rest !== "/" ? (rest.startsWith("/") ? rest : `/${rest}`) : "";
  return `localhost:${port}${path}`;
}

const PORT_STORAGE_PREFIX = "deus:local-preview-port:";

/** Last port chosen for this workspace's remote preview, or null if none stored yet. */
export function readStoredLocalPreviewPort(workspaceId: string): number | null {
  try {
    const stored = localStorage.getItem(PORT_STORAGE_PREFIX + workspaceId);
    return stored ? normalizePreviewPort(stored) : null;
  } catch {
    return null;
  }
}

export function storeLocalPreviewPort(workspaceId: string, port: number): void {
  try {
    localStorage.setItem(PORT_STORAGE_PREFIX + workspaceId, String(port));
  } catch {
    /* localStorage unavailable */
  }
}

/**
 * Only consume a queued preview navigation (e.g. background `BrowserShow`) when the
 * preview panel is visible, so hidden panels never open a remote tunnel without a click.
 */
export function shouldConsumePendingLocalPreview(visible: boolean, hasPending: boolean): boolean {
  return visible && hasPending;
}

/**
 * Skip resetting the desktop tab title/URL to blank `"Browser"` while a background
 * `BrowserShow` request is still waiting for the user to focus the preview tab.
 */
export function shouldSyncRemotePreviewTabMeta(
  selectedPort: number | null,
  hasPending: boolean
): boolean {
  return selectedPort !== null || !hasPending;
}
