/**
 * Single canonical reader for browser tool page metadata, URL classification,
 * and formatting across live BrowserShow handoffs, tool cards, end-of-turn
 * resource cards, and the tab-strip chip.
 */
import { isHttpUrl, isLoopbackHttpUrl } from "@shared/browser";
import { toolCardName } from "@shared/mcp-servers";
import type { Part, ToolPart, UnknownPart } from "@shared/protocol-types";
import type { PaginatedMessages } from "@shared/types/session";

export { isHttpUrl, isLoopbackHttpUrl };

export interface BrowserPageMeta {
  tool: string;
  url: string;
  title?: string;
  isShow: boolean;
  isLoopback: boolean;
}

export interface AgentBrowserPage {
  url: string;
  label: string;
}

const BROWSER_TOOLS_WITH_PAGE_URL: ReadonlySet<string> = new Set([
  "BrowserShow",
  "BrowserNavigate",
  "BrowserNavigateBack",
  "BrowserSnapshot",
  "BrowserScreenshot",
  "BrowserClick",
  "BrowserType",
  "BrowserHover",
  "BrowserSelectOption",
  "BrowserWaitFor",
  "BrowserBatchActions",
  "BrowserScroll",
  "BrowserSetViewport",
  "BrowserSetDevice",
]);

/** Compact domain + path display for tool cards and chips. */
export function formatBrowserDomain(url: string): string {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, "") + (u.port ? `:${u.port}` : "");
    return host + (u.pathname !== "/" ? u.pathname : "");
  } catch {
    return url.length > 40 ? `${url.slice(0, 40)}...` : url;
  }
}

/** Truncated host/path label for the workspace tab-strip chip. */
export function formatBrowserChipLabel(url: string): string {
  const full = formatBrowserDomain(url);
  return full.length > 32 ? `${full.slice(0, 31)}…` : full;
}

/** Parse `- Page URL:`, `- Page Title:`, or `Screenshot of <url>` from historical browser tool text. */
function parseBrowserPageText(text: string): { url?: string; title?: string } {
  const urlMatch = text.match(/(?:^|\n)-\s*Page URL:\s*(\S+)/);
  const screenshotMatch = urlMatch ? null : text.match(/Screenshot of (https?:\/\/\S+)/);
  const titleMatch = text.match(/(?:^|\n)-\s*Page Title:\s*(.+)/);
  const rawUrl = (urlMatch?.[1] ?? screenshotMatch?.[1])?.trim();
  const title = titleMatch?.[1]?.trim();
  return {
    ...(isHttpUrl(rawUrl) ? { url: rawUrl } : {}),
    ...(title ? { title } : {}),
  };
}

/** The host-tool wire carries text blocks. Only a successful BrowserShow
 * payload or its exact historical success receipt can supply a handoff. */
export function readBrowserShow(text: string): { url: string; title?: string } | undefined {
  if (text.startsWith("{")) {
    try {
      const page = JSON.parse(text)?.browserShow;
      if (typeof page?.url === "string" && isHttpUrl(page.url)) {
        return { url: page.url, ...(typeof page.title === "string" && { title: page.title }) };
      }
    } catch {
      // Incomplete or unrelated result.
    }
    return undefined;
  }
  const receipt =
    /^Sent to the Browser tab in Deus(?: \(it appears there when Deus is open on this workspace\))?: (\S+)\n- Page URL: \1(?:\n- Page Title: ([\s\S]+))?$/.exec(
      text
    );
  if (receipt && isHttpUrl(receipt[1])) return { url: receipt[1], title: receipt[2] };
  return undefined;
}

function safeToolCardName(part: ToolPart): string {
  if (typeof part.toolName !== "string") return part.mcp?.tool ?? "";
  return toolCardName(part);
}

function completedText(part: ToolPart): string {
  if (part.state.status !== "completed") return "";
  if (part.state.content && part.state.content.length > 0) {
    return part.state.content
      .filter((item): item is Extract<typeof item, { type: "text" }> => item.type === "text")
      .map((item) => item.text)
      .join("\n");
  }
  return part.state.output ?? "";
}

/**
 * Canonical reader for any completed browser tool part.
 * Returns normalized page metadata or null when the part is not a completed
 * browser tool call with a valid HTTP(S) page URL.
 */
export function browserPageOf(part: Part | UnknownPart): BrowserPageMeta | null {
  if ("raw" in part || part.type !== "tool") return null;
  if (part.state.status !== "completed") return null;
  const tool = safeToolCardName(part);
  if (!BROWSER_TOOLS_WITH_PAGE_URL.has(tool)) return null;

  const text = completedText(part);
  const meta = tool === "BrowserShow" ? readBrowserShow(text) : parseBrowserPageText(text);
  const input = part.state.input;
  const inputUrl =
    tool === "BrowserNavigate" && typeof input?.url === "string" ? input.url.trim() : undefined;
  const url = meta?.url ?? (isHttpUrl(inputUrl) ? inputUrl : undefined);
  if (!url) return null;

  const title = meta?.title;
  return {
    tool,
    url,
    ...(title ? { title } : {}),
    isShow: tool === "BrowserShow",
    isLoopback: isLoopbackHttpUrl(url),
  };
}

/** Derive the latest HTTP(S) page URL that a turn's browser tools interacted with. */
export function agentBrowserPage(parts: readonly (Part | UnknownPart)[]): AgentBrowserPage | null {
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (!part) continue;
    const page = browserPageOf(part);
    if (page) return { url: page.url, label: formatBrowserChipLabel(page.url) };
  }
  return null;
}

/**
 * Selector for TanStack Query `useMessages`: picks the latest browser page across
 * ALL assistant messages belonging to the current turn (stopping at the preceding
 * user message or an earlier turn), so emitting a follow-up text/non-browser
 * assistant message in the same turn does not hide the Agent browser chip.
 */
export function selectActiveAgentBrowserPage(
  data: PaginatedMessages | undefined
): AgentBrowserPage | null {
  const messages = data?.messages;
  if (!messages?.length) return null;
  let currentTurnId: string | null | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === "user") break;
    if (msg.role === "assistant") {
      if (currentTurnId === undefined) {
        currentTurnId = msg.turn_id ?? null;
      } else if (currentTurnId && msg.turn_id && msg.turn_id !== currentTurnId) {
        break;
      }
      const page = agentBrowserPage(msg.parts ?? []);
      if (page) return page;
    }
  }
  return null;
}
