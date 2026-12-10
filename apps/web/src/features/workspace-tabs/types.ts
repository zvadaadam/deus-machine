/**
 * Workspace Tabs — polymorphic tab model for the right-side workspace pane.
 *
 * Every tab in the right pane is one variant of `WorkspaceTab`:
 * - Multi-instance: `new-tab`, `terminal`, local `browser`, `file`
 * - Singleton-preferring: `changes`, `files`, `device`, `config` (Agent), cloud `browser`
 */

import { match } from "ts-pattern";
import { deriveTitleFromUrl, isBlankUrl } from "@/features/browser/types";

/** Tool tabs available in the workspace pane (kept aligned with legacy ContentTab). */
export type ContentTab =
  | "changes"
  | "files"
  | "artifacts"
  | "config"
  | "terminal"
  | "browser"
  | "device";

/** All tab kinds supported by the right-side browser-style tab bar. */
export type WorkspaceTabKind = "new-tab" | ContentTab | "file";

export type WorkspaceTab =
  | { id: string; kind: "new-tab" }
  | { id: string; kind: "changes" }
  | { id: string; kind: "files" }
  | { id: string; kind: "artifacts" }
  | { id: string; kind: "file"; path: string }
  | { id: string; kind: "terminal"; title: string }
  | {
      id: string;
      kind: "browser";
      url: string;
      title: string;
      isMobileView?: boolean;
      /** True for a cloud workspace's singleton sandbox preview tab (persists without a URL). */
      cloud?: boolean;
      /** True when opened or updated by the agent via BrowserShow in the background and not yet viewed. */
      unseen?: boolean;
      /** True when this tab was opened or driven by BrowserShow (eligible for reuse on subsequent shows). */
      agentShown?: boolean;
      /**
       * True while the tab's latest URL came from an unclicked BrowserShow auto-handoff.
       * Persisted across restarts so the loopback redirect guard re-arms before loading.
       */
      loopbackLocked?: boolean;
    }
  | { id: string; kind: "device" }
  | { id: string; kind: "config" };

/**
 * Virtual default tab ID shown when a workspace has no saved tabs yet.
 * Avoids mutating the store on render while presenting a real New Tab canvas.
 */
export const DEFAULT_NEW_TAB_ID = "default-new-tab";

export const DEFAULT_NEW_TAB: WorkspaceTab = {
  id: DEFAULT_NEW_TAB_ID,
  kind: "new-tab",
};

export function createTabId(kind: WorkspaceTabKind, workspaceId?: string | null): string {
  const uuid = crypto.randomUUID();
  if (kind === "browser") {
    const prefix = workspaceId ? `ws-${workspaceId.slice(0, 8)}-browser` : "browser-tab";
    return `${prefix}-${uuid.slice(0, 12)}`;
  }
  return `${kind}-${uuid.slice(0, 12)}`;
}

export function createNewTab(): Extract<WorkspaceTab, { kind: "new-tab" }> {
  return { id: createTabId("new-tab"), kind: "new-tab" };
}

export function createFileTab(path: string): Extract<WorkspaceTab, { kind: "file" }> {
  return { id: createTabId("file"), kind: "file", path };
}

export function createTerminalTab(title: string): Extract<WorkspaceTab, { kind: "terminal" }> {
  return { id: createTabId("terminal"), kind: "terminal", title };
}

export function createBrowserTabItem(
  workspaceId: string | null | undefined,
  url = "",
  options?: {
    cloud?: boolean;
    title?: string;
    unseen?: boolean;
    agentShown?: boolean;
    loopbackLocked?: boolean;
  }
): Extract<WorkspaceTab, { kind: "browser" }> {
  const cleanUrl = isBlankUrl(url) ? "" : url;
  const title = options?.title?.trim() || (cleanUrl ? deriveTitleFromUrl(cleanUrl) : "Browser");
  return {
    id: createTabId("browser", workspaceId),
    kind: "browser",
    url: cleanUrl,
    title,
    ...(options?.cloud ? { cloud: true } : {}),
    ...(options?.unseen ? { unseen: true } : {}),
    ...(options?.agentShown ? { agentShown: true } : {}),
    ...(options?.loopbackLocked ? { loopbackLocked: true } : {}),
  };
}

export function createToolTab(
  kind: ContentTab,
  workspaceId?: string | null,
  options?: { terminalTitle?: string; url?: string; cloud?: boolean }
): WorkspaceTab {
  return match(kind)
    .with("changes", () => ({ id: createTabId("changes"), kind: "changes" as const }))
    .with("files", () => ({ id: createTabId("files"), kind: "files" as const }))
    .with("artifacts", () => ({ id: createTabId("artifacts"), kind: "artifacts" as const }))
    .with("config", () => ({ id: createTabId("config"), kind: "config" as const }))
    .with("device", () => ({ id: createTabId("device"), kind: "device" as const }))
    .with("terminal", () => createTerminalTab(options?.terminalTitle ?? "Terminal 1"))
    .with("browser", () =>
      createBrowserTabItem(workspaceId, options?.url ?? "", { cloud: options?.cloud })
    )
    .exhaustive();
}

/** Extract filename from a workspace-relative path. */
export function basenameOfPath(filePath: string): string {
  const trimmed = filePath.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}
