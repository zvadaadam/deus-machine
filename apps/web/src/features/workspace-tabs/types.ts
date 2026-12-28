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

/** The tools a window opens by itself. A terminal is the backend's to open (`useOpenTerminal`). */
export type ToolTab = Exclude<ContentTab, "terminal">;

/** All tab kinds supported by the right-side browser-style tab bar. */
export type WorkspaceTabKind = "new-tab" | ContentTab | "file";

/** A Browser tab: the person's, or with `ownerSessionId` an agent's. */
export type BrowserWorkspaceTab = Extract<WorkspaceTab, { kind: "browser" }>;

export type AgentTab = BrowserWorkspaceTab & { ownerSessionId: string };

/** Whether an agent opened this tab. What is the person's own (reuse, saving, popups) leaves it out. */
export function isAgentTab(tab: WorkspaceTab): tab is AgentTab {
  return tab.kind === "browser" && tab.ownerSessionId !== undefined;
}

export type WorkspaceTab =
  | { id: string; kind: "new-tab" }
  | { id: string; kind: "changes" }
  | { id: string; kind: "files" }
  | { id: string; kind: "artifacts" }
  | { id: string; kind: "file"; path: string }
  /** A terminal's place, by its id in the backend. Its title comes with the backend's list. */
  | { id: string; kind: "terminal"; title?: string }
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
      /** The chat whose agent opened this tab and drives it, for the tab's life. Never saved. */
      ownerSessionId?: string;
      /** Its page is not loaded yet; a tab remembered from an earlier visit is asleep until it is first looked at. */
      asleep?: boolean;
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

export function createBrowserTabItem(
  workspaceId: string | null | undefined,
  url = "",
  options?: {
    cloud?: boolean;
    title?: string;
    unseen?: boolean;
    agentShown?: boolean;
    ownerSessionId?: string;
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
    ...(options?.ownerSessionId ? { ownerSessionId: options.ownerSessionId } : {}),
  };
}

export function createToolTab(
  kind: ToolTab,
  workspaceId?: string | null,
  options?: { url?: string; cloud?: boolean }
): WorkspaceTab {
  return match(kind)
    .with("changes", () => ({ id: createTabId("changes"), kind: "changes" as const }))
    .with("files", () => ({ id: createTabId("files"), kind: "files" as const }))
    .with("artifacts", () => ({ id: createTabId("artifacts"), kind: "artifacts" as const }))
    .with("config", () => ({ id: createTabId("config"), kind: "config" as const }))
    .with("device", () => ({ id: createTabId("device"), kind: "device" as const }))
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
