// Inspection, monitoring, capture, and viewport/device/media emulation tools.

import { z } from "zod";
import { readFileSync, unlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { type DeusTool, tool } from "@shared/host-tool";
import type { AgentBrowser } from "../agent-browser-client";
import {
  formatNetworkRequests,
  formatSnapshotResponse,
  parseConsoleEntries,
  textResult,
  withBrowserTool,
} from "./format";
import { rejectLeadingDash, SUPPORTED_BROWSER_DEVICES } from "./validation";

export function createInspectionTools(
  sessionId: string,
  getBrowser: () => AgentBrowser
): DeusTool<[signal?: AbortSignal]>[] {
  return [
    tool(
      "BrowserEvaluate",
      `Execute JavaScript in the page context of your private browser. Use to extract data, check element states, interact with page APIs (localStorage, etc.).

Use 'return' to get results. Example: 'return document.title'`,
      {
        code: z.string().describe("JavaScript code to execute. Use 'return' to get results."),
      },
      withBrowserTool(async (args, signal) => {
        const result = await getBrowser().run(["eval", "--stdin", "--json"], {
          stdinData: args.code,
          signal,
        });
        if (!result.success) return textResult(`Evaluate failed: ${result.error}`);

        const rawResult =
          result.data && Object.prototype.hasOwnProperty.call(result.data, "result")
            ? (result.data as Record<string, unknown>).result
            : result.data;
        const evalResult = typeof rawResult === "string" ? rawResult : JSON.stringify(rawResult);
        return textResult(`Evaluation result: ${evalResult}`);
      })
    ),

    tool(
      "BrowserConsoleMessages",
      `Returns console messages (log, info, warn, error, debug) captured in your private browser since the page loaded.
Use to check for JavaScript errors or debug application behavior.`,
      {
        level: z
          .enum(["log", "info", "warn", "error", "debug"])
          .optional()
          .describe("Filter console messages to a single level"),
        clear: z.boolean().optional().describe("Clear the captured console buffer after reading"),
      },
      withBrowserTool(async (args, signal) => {
        let data: Record<string, unknown> | null = null;
        if (args.clear) {
          const batch = await getBrowser().batch([["console"], ["console", "--clear"]], { signal });
          if (!batch.success) return textResult(`ConsoleMessages failed: ${batch.error}`);
          const readItem = batch.items[0];
          if (!readItem?.success) {
            return textResult(`ConsoleMessages failed: ${readItem?.error ?? "unknown error"}`);
          }
          data = readItem.result ?? null;
        } else {
          const result = await getBrowser().run(["console", "--json"], { signal });
          if (!result.success) return textResult(`ConsoleMessages failed: ${result.error}`);
          data = result.data;
        }

        let entries = parseConsoleEntries(data);
        if (args.level) entries = entries.filter((entry) => entry.level === args.level);

        if (entries.length === 0) {
          return textResult(
            args.clear
              ? "No console messages captured. Buffer cleared."
              : "No console messages captured."
          );
        }

        const formatted = entries.map((entry) => `[${entry.level}] ${entry.text}`).join("\n");
        const suffix = args.clear ? "\n\n(Console buffer cleared.)" : "";
        return textResult(`Console messages (${entries.length}):\n${formatted}${suffix}`);
      }),
      { readOnly: true }
    ),

    tool(
      "BrowserScreenshot",
      `Capture a screenshot of the current page in your private browser. Returns a PNG image.

Use to verify visual appearance, layout, or styling.
For structural/interactive analysis, prefer BrowserSnapshot instead.`,
      {
        ref: z
          .string()
          .optional()
          .describe("Element ref to screenshot just that element (e.g., '@e5')"),
      },
      withBrowserTool(async (args, signal) => {
        if (args.ref) {
          const bad = rejectLeadingDash(args.ref, "ref");
          if (bad) return textResult(`Screenshot failed: ${bad}`);
        }
        const screenshotPath = join(tmpdir(), `deus-screenshot-${sessionId}-${Date.now()}.png`);
        const screenshotCmd = args.ref
          ? ["screenshot", "--", args.ref, screenshotPath]
          : ["screenshot", "--", screenshotPath];

        const batch = await getBrowser().batch([screenshotCmd, ["get", "url"]], {
          timeoutMs: 15_000,
          signal,
        });
        if (!batch.success) return textResult(`Screenshot failed: ${batch.error}`);

        const [shotItem, urlItem] = batch.items;
        if (!shotItem?.success) {
          return textResult(`Screenshot failed: ${shotItem?.error ?? "unknown error"}`);
        }

        const parts: Array<{ type: string; [key: string]: unknown }> = [];
        try {
          const imageBuffer = readFileSync(screenshotPath);
          parts.push({
            type: "image",
            data: imageBuffer.toString("base64"),
            mimeType: "image/png",
          });
        } catch {
          // File read failed — return text-only response
        } finally {
          try {
            unlinkSync(screenshotPath);
          } catch {
            // Ignore cleanup errors
          }
        }

        const url =
          urlItem?.success && typeof urlItem.result?.url === "string" ? urlItem.result.url : "";
        let context = url ? `Screenshot of ${url}` : "Screenshot captured.";
        if (args.ref) context += ` (element: ${args.ref})`;
        parts.push({ type: "text", text: context });

        return { content: parts };
      }),
      { readOnly: true }
    ),

    tool(
      "BrowserNetworkRequests",
      `Returns network requests captured in your private browser since the page loaded. Use to debug API calls and check response status codes.`,
      {
        filter: z
          .string()
          .optional()
          .describe("Only return requests whose URL matches this substring"),
        clear: z
          .boolean()
          .optional()
          .describe("Clear the captured network request log after reading"),
      },
      withBrowserTool(async (args, signal) => {
        if (args.filter) {
          const bad = rejectLeadingDash(args.filter, "filter");
          if (bad) return textResult(`NetworkRequests failed: ${bad}`);
        }
        const readCmd = ["network", "requests"];
        if (args.filter) readCmd.push("--filter", args.filter);

        let data: Record<string, unknown> | null = null;
        if (args.clear) {
          const batch = await getBrowser().batch([readCmd, ["network", "requests", "--clear"]], {
            signal,
          });
          if (!batch.success) return textResult(`NetworkRequests failed: ${batch.error}`);
          const readItem = batch.items[0];
          if (!readItem?.success) {
            return textResult(`NetworkRequests failed: ${readItem?.error ?? "unknown error"}`);
          }
          data = readItem.result ?? null;
        } else {
          const result = await getBrowser().run([...readCmd, "--json"], { signal });
          if (!result.success) return textResult(`NetworkRequests failed: ${result.error}`);
          data = result.data;
        }

        const { count, lines } = formatNetworkRequests(data);
        if (count === 0) {
          return textResult(
            args.clear
              ? "No network requests captured. Log cleared."
              : "No network requests captured."
          );
        }

        const suffix = args.clear ? "\n\n(Network request log cleared.)" : "";
        return textResult(`Network requests (${count}):\n${lines.join("\n")}${suffix}`);
      }),
      { readOnly: true }
    ),

    tool(
      "BrowserSetViewport",
      "Set your private browser's viewport to custom dimensions for responsive testing. Returns a page snapshot showing the new layout.",
      {
        width: z.number().min(320).max(3840).describe("Viewport width in CSS pixels"),
        height: z.number().min(240).max(2160).describe("Viewport height in CSS pixels"),
        deviceScaleFactor: z
          .number()
          .min(1)
          .max(4)
          .optional()
          .describe("Device pixel ratio (default: 1)"),
      },
      withBrowserTool(async (args, signal) => {
        const scale = args.deviceScaleFactor ?? 1;
        const response = await getBrowser().execWithSnapshot(
          ["set", "viewport", String(args.width), String(args.height), String(scale)],
          { signal }
        );
        if (response.error) return textResult(`SetViewport failed: ${response.error}`);

        return textResult(
          formatSnapshotResponse("set_viewport", response.snapshot, response.url, response.title, [
            `Viewport: ${args.width}x${args.height} @${scale}x`,
          ])
        );
      })
    ),

    tool(
      "BrowserSetDevice",
      `Emulate a specific device (viewport, user agent, touch) in your private browser. Supported: ${SUPPORTED_BROWSER_DEVICES.join(", ")}. Returns a page snapshot.`,
      {
        device: z.enum(SUPPORTED_BROWSER_DEVICES).describe("Device name to emulate"),
      },
      withBrowserTool(async (args, signal) => {
        const response = await getBrowser().execWithSnapshot(["set", "device", args.device], {
          signal,
        });
        if (response.error) return textResult(`SetDevice failed: ${response.error}`);

        return textResult(
          formatSnapshotResponse("set_device", response.snapshot, response.url, response.title, [
            `Device: ${args.device}`,
          ])
        );
      })
    ),

    tool(
      "BrowserSetMedia",
      "Emulate CSS media features in your private browser for testing dark/light mode and accessibility preferences.",
      {
        colorScheme: z.enum(["dark", "light"]).optional().describe("Emulated prefers-color-scheme"),
        reducedMotion: z.boolean().optional().describe("Emulate prefers-reduced-motion: reduce"),
      },
      withBrowserTool(async (args, signal) => {
        if (args.colorScheme === undefined && args.reducedMotion === undefined) {
          return textResult("Provide at least one of colorScheme or reducedMotion.");
        }
        const mediaArgs = ["set", "media"];
        if (args.colorScheme !== undefined) mediaArgs.push(args.colorScheme);
        if (args.reducedMotion !== undefined) {
          mediaArgs.push(args.reducedMotion ? "reduced-motion" : "no-reduced-motion");
        }
        mediaArgs.push("--json");
        const result = await getBrowser().run(mediaArgs, { signal });
        if (!result.success)
          return textResult(`SetMedia failed: ${result.error ?? "unknown error"}`);

        return textResult(
          `Media emulation set: color-scheme=${args.colorScheme ?? "default"}, reduced-motion=${args.reducedMotion ?? false}`
        );
      })
    ),
  ];
}
