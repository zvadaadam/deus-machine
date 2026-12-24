import { appHistory } from "@/shared/lib/appHistory";
import { useSyncExternalStore } from "react";
import { isWorkspaceLinkId } from "@shared/workspace-link";
import { capabilities } from "@/platform/capabilities";
import { getServerIdFromUrl } from "@/shared/config/backend.config";
import { workspaceAddress, workspaceChatId } from "@/features/workspace/lib/workspaceAddress";
import { uiActions } from "@/shared/stores/uiStore";

/** Where a board is created: the board address with this in place of an id. */
export const NEW_BOARD = "new";

export interface BoardLink {
  boardId: string;
  thread?: number;
}

export interface BoardThreadLink {
  boardId: string;
  thread: number;
}

const deusBoardHosts = new Set(["deusmachine.ai", "app.deusmachine.ai"]);

function parsePositiveThread(raw: unknown): number | undefined {
  if (typeof raw !== "string" && typeof raw !== "number") return undefined;
  const text = String(raw);
  if (!/^[1-9]\d*$/.test(text)) return undefined;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : undefined;
}

export function boardSearch(search: Record<string, unknown>): { thread?: number } {
  const thread = parsePositiveThread(search.thread);
  return thread !== undefined ? { thread } : {};
}

export function boardAddress({ boardId, thread }: BoardLink) {
  const server = getServerIdFromUrl();
  return `${server ? "/s/" + encodeURIComponent(server) : ""}/b/${encodeURIComponent(boardId)}${thread ? "?thread=" + thread : ""}`;
}

export function boardLink({ boardId, thread }: BoardLink): string {
  const params = new URLSearchParams({ id: boardId });
  if (thread !== undefined) params.set("thread", String(thread));
  return `deus://board?${params}`;
}

export function linkToBoard(link: BoardLink): string {
  if (capabilities.singleWindow) return boardLink(link);
  const address = boardAddress(link);
  return typeof window !== "undefined" ? new URL(address, window.location.origin).href : address;
}

function parseBoardPath(pathname: string, searchParams: URLSearchParams): BoardThreadLink | null {
  const boardId = /^(?:\/s\/[^/]+)?\/b\/([^/]+)\/?$/.exec(pathname)?.[1];
  if (!isWorkspaceLinkId(boardId)) return null;
  const threads = searchParams.getAll("thread");
  if (threads.length !== 1) return null;
  const thread = parsePositiveThread(threads[0]);
  return thread !== undefined ? { boardId, thread } : null;
}

export function parseBoardThreadLink(
  href: string,
  currentBoardId?: string
): BoardThreadLink | null {
  const trimmed = href.trim();
  if (!trimmed) return null;

  const shorthand = /^(?:thread:|#thread-)([1-9]\d*)$/i.exec(trimmed);
  if (shorthand) {
    if (!currentBoardId) return null;
    const thread = parsePositiveThread(shorthand[1]);
    return thread !== undefined ? { boardId: currentBoardId, thread } : null;
  }

  if (/^deus:\/\/board(?:\/|\?|$)/i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return null;
    }
    if (url.protocol !== "deus:" || url.host.toLowerCase() !== "board") return null;
    if (url.pathname !== "" && url.pathname !== "/") return null;
    const ids = url.searchParams.getAll("id");
    const threads = url.searchParams.getAll("thread");
    if (ids.length !== 1 || threads.length !== 1) return null;
    const boardId = ids[0];
    const thread = parsePositiveThread(threads[0]);
    if (!isWorkspaceLinkId(boardId) || thread === undefined) return null;
    return { boardId, thread };
  }

  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    let url: URL;
    try {
      url = new URL(trimmed, "https://localhost");
    } catch {
      return null;
    }
    return parseBoardPath(url.pathname, url.searchParams);
  }

  if (/^https?:\/\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return null;
    }
    const sameOrigin = typeof window !== "undefined" && url.origin === window.location.origin;
    const deusOrigin = url.protocol === "https:" && deusBoardHosts.has(url.hostname.toLowerCase());
    if (!sameOrigin && !deusOrigin) return null;
    return parseBoardPath(url.pathname, url.searchParams);
  }

  return null;
}

export function isBoardThreadHref(href: string): boolean {
  const trimmed = href.trim();
  if (/^(?:thread:|#thread-|deus:\/\/board(?:\/|\?|$))/i.test(trimmed)) return true;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    try {
      const url = new URL(trimmed, "https://localhost");
      const match = /^(?:\/s\/[^/]+)?\/b\/([^/]+)\/?$/.exec(url.pathname);
      if (match && (isWorkspaceLinkId(match[1]) || url.searchParams.has("thread"))) return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function openBoard(boardId: string, thread?: number) {
  uiActions.closeAllModals();
  const href = boardAddress({ boardId, thread });
  if (appHistory().location.href !== href) appHistory().push(href);
}

function readAddress(href: string): BoardLink | undefined {
  const url = new URL(href, "https://localhost");
  const boardId = /^(?:\/s\/[^/]+)?\/b\/([^/]+)\/?$/.exec(url.pathname)?.[1];
  if (!boardId || (boardId !== NEW_BOARD && !isWorkspaceLinkId(boardId))) return;
  return { boardId, ...boardSearch(Object.fromEntries(url.searchParams)) };
}

const listen = (notify: () => void) => appHistory().subscribe(notify);
const current = () => appHistory().location.href;
export function useBoardAddress() {
  return readAddress(useSyncExternalStore(listen, current, () => "/"));
}

/** Home can already be selected behind a board, including in the desktop’s single window. */
export function leaveBoard(workspaceId?: string) {
  if (
    typeof window === "undefined" ||
    !window.location?.pathname.includes("/b/") ||
    !readAddress(appHistory().location.href)
  )
    return;
  const server = getServerIdFromUrl();
  const workspace = capabilities.singleWindow ? undefined : workspaceId;
  appHistory().push(workspaceAddress(server, workspace, workspaceChatId(workspace)));
}
