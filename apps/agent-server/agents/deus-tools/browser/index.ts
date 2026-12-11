// BrowserShow — the single browser MCP tool exposed to agents.
//
// Agents drive their private headless browser directly through the bundled
// `agent-browser` CLI on PATH (scoped to their chat's session by turn env),
// mirroring how Deus ships `agent-device` for simulators. Only `BrowserShow`
// remains an MCP tool so live loopback auto-handoff and chat preview cards stay
// first-class across every harness.

import { z } from "zod";
import { type DeusTool, tool } from "@shared/host-tool";
import { getErrorMessage } from "@shared/lib/errors";
import { browserFor } from "../agent-browser-client";

/** Normalize and validate an HTTP(S) URL safe to open in the person's Browser tab. */
export function normalizeShowUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith("-")) return null;
  let candidate = trimmed;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    const isLocal = /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(\/|\?|#|$)/i.test(candidate);
    if (isLocal) {
      candidate = `http://${candidate}`;
    } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:(?!\d+(\/|\?|#|$))/.test(candidate)) {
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

function browserError(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true };
}

export function createBrowserTools(sessionId: string): DeusTool<[signal?: AbortSignal]>[] {
  return [
    tool(
      "BrowserShow",
      `Hand a page off to the person's Browser tab in Deus so they can see and interact with it.

Defaults to the URL your private \`agent-browser\` session is currently on when 'url' is omitted.
Use this whenever the person asks to open, preview, or look at a page — \`agent-browser\` runs in your own private headless browser that the person does not see.`,
      {
        url: z
          .string()
          .optional()
          .describe(
            "HTTP(S) URL to send to the person's Browser tab. Omit to show your private browser's current page."
          ),
        title: z.string().optional().describe("Optional short label for the page being shown."),
      },
      async (args, signal) => {
        try {
          let resolvedUrl: string | null = null;
          let resolvedTitle = args.title?.trim() || undefined;

          if (args.url !== undefined) {
            resolvedUrl = normalizeShowUrl(args.url);
            if (!resolvedUrl) {
              return browserError("Only HTTP and HTTPS URLs can be shown in the Browser tab.");
            }
          } else {
            const current = await browserFor(sessionId).getCurrentPage(signal);
            if (!current?.url) {
              return browserError(
                "Your private browser has no page open yet. Pass a 'url' to BrowserShow or open one with `agent-browser open <url>` first."
              );
            }
            resolvedUrl = normalizeShowUrl(current.url);
            if (!resolvedUrl) {
              return browserError(
                "The current page cannot be shown in the Browser tab. Pass an HTTP or HTTPS URL."
              );
            }
            if (!resolvedTitle && current.title) resolvedTitle = current.title;
          }

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({ browserShow: { url: resolvedUrl, title: resolvedTitle } }),
              },
            ],
          };
        } catch (err: unknown) {
          return browserError(`Browser not available: ${getErrorMessage(err)}`);
        }
      },
      { readOnly: true }
    ),
  ];
}
