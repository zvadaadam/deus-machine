// Shared response formatting and wrapper helpers for browser automation tools.

import { existsSync, mkdirSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { getErrorMessage } from "@shared/lib/errors";
import type { ElementBox } from "../agent-browser-client";

export const SNAPSHOT_SIZE_THRESHOLD = 25 * 1024; // 25 KB for action tools
export const SNAPSHOT_SIZE_THRESHOLD_LARGE = 200 * 1024; // 200 KB for BrowserSnapshot
const PREVIEW_LINE_COUNT = 50;
const browserLogsDir = () => join(homedir(), ".deus", "browser-logs");

export type ToolContent = { content: Array<{ type: string; [key: string]: unknown }> };

/** Build a single-text-block tool result. */
export function textResult(text: string): { content: [{ type: "text"; text: string }] } {
  return { content: [{ type: "text", text }] };
}

export function browserError(text: string) {
  return { ...textResult(text), isError: true };
}

/** Wrap a tool handler with ref normalization and error catch for browser unavailability. */
export function withBrowserTool<TArgs>(
  fn: (args: TArgs, signal?: AbortSignal) => Promise<ToolContent>
): (args: TArgs, signal?: AbortSignal) => Promise<ToolContent> {
  return async (args: TArgs, signal?: AbortSignal) => {
    const normalized = args as Record<string, unknown>;
    if (typeof normalized.ref === "string") {
      const trimmed = normalized.ref.trim();
      normalized.ref = trimmed || undefined;
    }
    try {
      return await fn(args, signal);
    } catch (err: unknown) {
      return browserError(`Browser not available: ${getErrorMessage(err)}`);
    }
  };
}

/** Redact sensitive arguments (passwords, tokens) from batch action summaries. */
export function summarizeBatchAction(action: string[]): string {
  const [command, firstArg] = action;
  if (command === "fill" || command === "type") {
    return [command, firstArg ?? "<?>", "<redacted>"].join(" ");
  }
  return action.join(" ");
}

export interface ConsoleEntry {
  level: string;
  text: string;
}

function normalizeConsoleLevel(raw: unknown): string {
  const value = typeof raw === "string" ? raw.toLowerCase() : "log";
  return value === "warning" ? "warn" : value;
}

export function parseConsoleEntries(data: Record<string, unknown> | null): ConsoleEntry[] {
  if (!data) return [];
  const raw = Array.isArray(data.messages)
    ? data.messages
    : Array.isArray(data.entries)
      ? data.entries
      : null;
  if (!raw) return [];
  return raw.map((item) => {
    if (typeof item === "string") return { level: "log", text: item };
    if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      const level = normalizeConsoleLevel(rec.type ?? rec.level);
      const text =
        typeof rec.text === "string"
          ? rec.text
          : typeof rec.message === "string"
            ? rec.message
            : JSON.stringify(rec);
      return { level, text };
    }
    return { level: "log", text: String(item) };
  });
}

export function formatNetworkRequests(data: Record<string, unknown> | null): {
  count: number;
  lines: string[];
} {
  if (!data || !Array.isArray(data.requests)) return { count: 0, lines: [] };
  const lines = data.requests.map((item) => {
    if (typeof item === "string") return item;
    if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      const method = typeof rec.method === "string" ? rec.method : "GET";
      const status =
        typeof rec.status === "number" || typeof rec.status === "string" ? String(rec.status) : "-";
      const resourceType =
        typeof rec.resourceType === "string" && rec.resourceType ? ` [${rec.resourceType}]` : "";
      const url = typeof rec.url === "string" ? rec.url : JSON.stringify(rec);
      return `${method} ${status}${resourceType} ${url}`;
    }
    return String(item);
  });
  return { count: lines.length, lines };
}

/**
 * Format a snapshot response with file-based fallback for large snapshots.
 * Optionally includes element bounding box for screen recording.
 */
export function formatSnapshotResponse(
  action: string,
  snapshot: string | undefined,
  pageUrl?: string,
  pageTitle?: string,
  detailLines?: string[],
  sizeThreshold: number = SNAPSHOT_SIZE_THRESHOLD,
  elementBox?: ElementBox | null
): string {
  const sections: string[] = [`### Action: ${action}`];
  if (detailLines && detailLines.length > 0) {
    for (const line of detailLines) sections.push(`- ${line}`);
  }

  if (elementBox) {
    const cx = Math.round(elementBox.x + elementBox.width / 2);
    const cy = Math.round(elementBox.y + elementBox.height / 2);
    sections.push(
      "",
      "### Element",
      `- Bounding box: x=${Math.round(elementBox.x)} y=${Math.round(elementBox.y)} w=${Math.round(elementBox.width)} h=${Math.round(elementBox.height)}`,
      `- Center: (${cx}, ${cy})`
    );
  }

  sections.push("", "### Page state");
  if (pageUrl) sections.push(`- Page URL: ${pageUrl}`);
  if (pageTitle) sections.push(`- Page Title: ${pageTitle}`);

  if (!snapshot) {
    sections.push("- Page Snapshot: (not available)");
    return sections.join("\n");
  }

  const snapshotBytes = Buffer.byteLength(snapshot, "utf-8");
  const snapshotLines = snapshot.split("\n");

  if (snapshotBytes <= sizeThreshold) {
    sections.push(`- Page Snapshot (${snapshotLines.length} lines)`, "", snapshot);
    return sections.join("\n");
  }

  let filePath: string | null = null;
  try {
    const logsDir = browserLogsDir();
    if (!existsSync(logsDir)) mkdirSync(logsDir, { recursive: true });
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    filePath = join(logsDir, `snapshot-${timestamp}.log`);
    writeFileSync(filePath, snapshot, "utf-8");
  } catch (err: unknown) {
    console.warn(`[browser] Failed to write snapshot file: ${getErrorMessage(err)}`);
  }

  if (filePath) {
    sections.push(
      `- Page Snapshot: Large snapshot (${snapshotBytes} bytes, ${snapshotLines.length} lines) written to file`,
      `- Snapshot File: ${filePath}`,
      `- Preview (first ${PREVIEW_LINE_COUNT} lines):`,
      "",
      snapshotLines.slice(0, PREVIEW_LINE_COUNT).join("\n")
    );
  } else {
    sections.push(
      `- Page Snapshot: Large snapshot (${snapshotBytes} bytes, ${snapshotLines.length} lines) — truncated inline`,
      "",
      snapshotLines.slice(0, PREVIEW_LINE_COUNT).join("\n")
    );
  }

  const remaining = snapshotLines.length - PREVIEW_LINE_COUNT;
  if (remaining > 0) {
    sections.push(
      "",
      filePath ? `... (${remaining} more lines in file)` : `... (${remaining} more lines truncated)`
    );
  }
  return sections.join("\n");
}
