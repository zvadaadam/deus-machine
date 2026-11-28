// Navigation, snapshot, and BrowserShow handoff tools.

import { z } from "zod";
import { type DeusTool, tool } from "@shared/host-tool";
import type { AgentBrowser } from "../agent-browser-client";
import {
  formatSnapshotResponse,
  SNAPSHOT_SIZE_THRESHOLD_LARGE,
  textResult,
  withBrowserTool,
} from "./format";
import { normalizeShowUrl, rejectLeadingDash } from "./validation";

export function createNavigationTools(
  getBrowser: () => AgentBrowser,
  getExistingBrowser: () => AgentBrowser | undefined
): DeusTool<[signal?: AbortSignal]>[] {
  return [
    tool(
      "BrowserShow",
      `Hand a page off to the person's Browser tab in Deus so they can see and interact with it.

Defaults to the URL your private browser is currently on when 'url' is omitted.
Use this whenever the person asks to open, preview, or look at a page — your other Browser* tools run in your own private headless browser that the person does not see.`,
      {
        url: z
          .string()
          .optional()
          .describe(
            "HTTP(S) URL to send to the person's Browser tab. Omit to show your private browser's current page."
          ),
        title: z.string().optional().describe("Optional short label for the page being shown."),
      },
      withBrowserTool(async (args, signal) => {
        let resolvedUrl: string | null = null;
        let resolvedTitle = args.title?.trim() || undefined;

        if (args.url !== undefined) {
          resolvedUrl = normalizeShowUrl(args.url);
          if (!resolvedUrl) {
            return textResult(
              `Cannot show "${args.url}" in the Browser tab: only http:// and https:// URLs are supported.`
            );
          }
        } else {
          const current = await getExistingBrowser()?.getCurrentPage(signal);
          if (!current?.url) {
            return textResult(
              "Your private browser has no page open yet. Pass a 'url' to BrowserShow or navigate with BrowserNavigate first."
            );
          }
          resolvedUrl = normalizeShowUrl(current.url);
          if (!resolvedUrl) {
            return textResult(
              `Your private browser is on "${current.url}", which cannot be opened in the Browser tab. Pass an http:// or https:// 'url' instead.`
            );
          }
          if (!resolvedTitle && current.title) resolvedTitle = current.title;
        }

        const lines = [
          `Sent to the Browser tab in Deus (it appears there when Deus is open on this workspace): ${resolvedUrl}`,
          `- Page URL: ${resolvedUrl}`,
        ];
        if (resolvedTitle) lines.push(`- Page Title: ${resolvedTitle}`);
        return textResult(lines.join("\n"));
      }),
      { readOnly: true }
    ),

    tool(
      "BrowserSnapshot",
      `Capture an accessibility snapshot of the current page in your private browser. Returns a YAML-formatted tree with element roles, names, and reference IDs (@e1, @e2).

Use ref IDs to target elements with BrowserClick, BrowserType, BrowserHover, BrowserSelectOption.

Options:
- filter: "interactive" shows only buttons/links/inputs (recommended for most tasks). "compact" removes empty structural nodes. "all" (default) shows full tree.
- depth: Limit nesting depth (e.g., 3 for shallow pages).
- selector: CSS selector to scope the snapshot (e.g., "#main", ".form-container").

For large pages, the snapshot is saved to a file and a preview is returned.`,
      {
        filter: z
          .enum(["all", "interactive", "compact"])
          .optional()
          .describe(
            "Filter mode: 'interactive' shows only actionable elements, 'compact' removes empty nodes, 'all' shows full tree (default)"
          ),
        depth: z.number().optional().describe("Limit tree depth to N levels"),
        selector: z
          .string()
          .optional()
          .describe("CSS selector to scope snapshot to a subtree (e.g., '#main')"),
      },
      withBrowserTool(async (args, signal) => {
        if (args.selector) {
          const bad = rejectLeadingDash(args.selector, "selector");
          if (bad) return textResult(`Error capturing snapshot: ${bad}`);
        }
        const response = await getBrowser().getSnapshot(
          {
            interactive: args.filter === "interactive",
            compact: args.filter === "compact",
            depth: args.depth,
            selector: args.selector,
          },
          { timeoutMs: 20_000, signal }
        );
        if (response.error) return textResult(`Error capturing snapshot: ${response.error}`);

        return textResult(
          formatSnapshotResponse(
            "snapshot",
            response.snapshot,
            response.url,
            response.title,
            args.filter ? [`Filter: ${args.filter}`] : undefined,
            SNAPSHOT_SIZE_THRESHOLD_LARGE
          )
        );
      }),
      { readOnly: true }
    ),

    tool(
      "BrowserNavigate",
      `Navigate your own private headless browser to a URL for testing or inspection. Returns an accessibility snapshot of the loaded page.

The person does not see this browser. Call BrowserShow whenever you want to open a page in the person's Browser tab.`,
      {
        url: z.string().describe("The URL to navigate to"),
      },
      withBrowserTool(async (args, signal) => {
        const bad = rejectLeadingDash(args.url.trim(), "url");
        if (bad) return textResult(`Navigation failed: ${bad}`);
        const response = await getBrowser().execWithSnapshot(["open", "--", args.url], {
          timeoutMs: 30_000,
          signal,
        });
        if (response.error) return textResult(`Navigation failed: ${response.error}`);

        return textResult(
          formatSnapshotResponse("navigate", response.snapshot, response.url, response.title)
        );
      })
    ),

    tool(
      "BrowserNavigateBack",
      `Go back to the previous page in your private browser's history. Returns a snapshot of the page.`,
      {},
      withBrowserTool(async (_args, signal) => {
        const response = await getBrowser().execWithSnapshot(["back"], { signal });
        if (response.error) return textResult(`NavigateBack failed: ${response.error}`);

        return textResult(
          formatSnapshotResponse("navigate_back", response.snapshot, response.url, response.title)
        );
      })
    ),
  ];
}
