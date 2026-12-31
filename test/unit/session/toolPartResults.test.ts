import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { ToolPart, ToolResultContent } from "@shared/protocol-types";
import { SessionProvider } from "@/features/session/context";
import { ToolPartBlock } from "@/features/session/ui/blocks/ToolPartBlock";
import type { BaseToolRendererProps } from "@/features/session/ui/tools/components/BaseToolRenderer";
import { GlobToolRenderer } from "@/features/session/ui/tools/renderers/GlobToolRenderer";

vi.mock("@/shared/theme/ThemeProvider", () => ({ useTheme: () => ({ actualTheme: "light" }) }));
vi.mock("@/features/file-browser/api/useFileUrl", () => ({
  useFileUrl: (_kind: string, path?: string) => ({ url: path }),
}));

vi.mock("@/features/session/ui/tools/components/BaseToolRenderer", async (importOriginal) => {
  const { BaseToolRenderer } =
    await importOriginal<
      typeof import("@/features/session/ui/tools/components/BaseToolRenderer")
    >();
  return {
    BaseToolRenderer: (props: BaseToolRendererProps) =>
      createElement(BaseToolRenderer, { ...props, defaultExpanded: true }),
  };
});

function completed(
  tool: string,
  toolName: string,
  input: Record<string, unknown>,
  output = "",
  content?: ToolResultContent[]
): ToolPart {
  return {
    type: "tool",
    id: "part",
    sessionId: "session",
    messageId: "message",
    toolCallId: "call",
    kind: "other",
    toolName,
    mcp: { server: "deus_chat_tools", tool },
    state: { status: "completed", input, output, content, time: { start: 1, end: 2 } },
  };
}

function renderInChat(children: ReactElement, insideSubagent = false) {
  return renderToStaticMarkup(
    createElement(SessionProvider, {
      sessionId: "session",
      sessionStatus: "idle",
      insideSubagent,
      subagentMessages: new Map(),
      children,
    })
  );
}

it("renders a nested step as a tool, with no action in the parent chat", () => {
  const part = completed("PersonStep", "mcp__deus_chat_tools__PersonStep", { step: "github" });
  const nested = renderInChat(createElement(ToolPartBlock, { part }), true);
  expect(nested).toContain("PersonStep");
  expect(nested).not.toContain('aria-label="GitHub"');
});

function expanded(part: ToolPart) {
  return renderInChat(createElement(ToolPartBlock, { part }));
}

it.each([
  ["http://localhost:3000/app", "Shown in Browser"],
  ["https://example.org/app", "Browser link"],
])("labels the BrowserShow receipt for %s", (url, label) => {
  const text = JSON.stringify({ browserShow: { url } });
  expect(expanded(completed("BrowserShow", "BrowserShow", {}, text))).toContain(label);
});

it.each([
  ["fixture_read", { toolSummary: "Read fixture counter" }],
  ["fixture_mark", { toolSummary: "Increment fixture counter" }],
  ["GetWorkspaceDiff", { stat: true, toolSummary: "Get workspace diff stat" }],
] as const)(
  "shows the recorded %s call and its input when the completed host part has no result",
  (tool, input) => {
    const html = expanded(completed(tool, "mcp_deus_chat_tools_" + tool, input));
    expect(html).toContain(`Collapse ${tool} tool details`);
    expect(html).toContain(input.toolSummary);
    expect(html).toContain("Input:");
    expect(html).toContain("No result recorded");
    expect(html).not.toContain("Output:");
    expect(html).not.toContain("No changes found");
    expect(html).not.toContain("tool-loading-shimmer");
  }
);

it.each([
  ["GetWorkspaceDiff", "No changes found"],
  ["GetTerminalOutput", "No terminal output available"],
])("shows %s's empty result only after the call finishes", (tool, emptyLabel) => {
  const part = completed(tool, tool, {}, "", [{ type: "text", text: "" }]);
  const pending = expanded({
    ...part,
    state: { status: "in_progress", input: { toolSummary: "Check state" }, time: { start: 1 } },
  });
  expect(pending).toContain("Check state");
  expect(pending).toContain("tool-loading-shimmer");
  expect(pending).not.toContain(emptyLabel);
  const html = expanded(part);
  expect(html).toContain(emptyLabel);
  expect(html).not.toContain("No result recorded");
});

it("shows the glob input without a file count when the result is absent", () => {
  const html = renderInChat(
    createElement(GlobToolRenderer, {
      toolUse: { type: "tool_use", id: "glob", name: "Glob", input: { pattern: "*.ts" } },
    })
  );
  expect(html).toContain("*.ts");
  expect(html).toContain("No result recorded");
  expect(html).not.toMatch(/no files/i);
});

it("keeps in-progress calls and recorded errors out of the missing-result state", () => {
  const part = completed("GetWorkspaceDiff", "GetWorkspaceDiff", {});
  const time = { start: 1, end: 2 };
  const pending = expanded({ ...part, state: { status: "in_progress", input: {}, time } });
  const failed = expanded({
    ...part,
    state: { status: "failed", input: {}, time, error: "Repo closed" },
  });
  expect(pending).not.toContain("No result recorded");
  expect(failed).toContain("Repo closed");
  expect(failed).not.toContain("No result recorded");
});

it("keeps the code and line count for a text Read", () => {
  const part = completed("Read", "Read", { file_path: "example.ts" }, "const x = 1;\nconst y = 2;");
  const html = expanded({ ...part, mcp: undefined });
  expect(html).toContain("const x = 1;");
  expect(html).toContain("2 lines");
});

it("shows render progress and plays the video returned by recording_status", () => {
  const stop = completed(
    "recording_stop",
    "recording_stop",
    {},
    JSON.stringify({
      status: "rendering",
      progress: "38%",
    })
  );
  expect(expanded(stop)).toContain("Rendering · 38%");
  const video = { status: "done", outputPath: "/tmp/demo.mp4", duration: 12 };
  const result = completed("recording_status", "mcp__deus_chat_tools__recording_status", {}, "", [
    { type: "text", text: JSON.stringify({ status: "complete", video }) },
  ]);
  expect(expanded(result)).toContain('aria-label="Open recording player"');
});

it("shows why a recording stop failed", () => {
  const part = completed("recording_stop", "recording_stop", {});
  const html = expanded({
    ...part,
    state: { status: "failed", input: {}, time: { start: 1, end: 2 }, error: "Encoder stopped" },
  });
  expect(html).toContain("Encoder stopped");
});

it("shows a cancelled KillShell without claiming the process was terminated", () => {
  const input = { shell_id: "shell-1" };
  const part = { ...completed("KillShell", "KillShell", input, "Shell stopped"), mcp: undefined };
  const html = expanded({
    ...part,
    state: { status: "cancelled", input, time: { start: 1, end: 2 } },
  });
  expect(html).toContain("Cancelled");
  expect(html).not.toContain("terminated successfully");
  expect(expanded(part)).toContain("Background process terminated successfully");
});

it.each([
  [
    "Claude's content",
    completed("GetWorkspaceDiff", "mcp__deus_chat_tools__GetWorkspaceDiff", { stat: true }, "", [
      { type: "text", text: " src.ts | 1 +" },
    ]),
    " src.ts | 1 +",
  ],
  [
    "Codex's clean diff",
    completed(
      "GetWorkspaceDiff",
      "deus_chat_tools.GetWorkspaceDiff",
      { arguments: { stat: true } },
      "No changes found."
    ),
    "No changes found.",
  ],
] as const)("shows %s in the Workspace Diff card", (_name, part, expected) => {
  const html = expanded(part);
  expect(html).toContain("Collapse Workspace Diff tool details");
  expect(html).toContain(expected);
  expect(html).toContain(">stat<");
});

it("keeps native and other servers' completed parts on their regular cards with an empty output", () => {
  const native = { ...completed("Grep", "Grep", { pattern: "needle" }), mcp: undefined };
  expect(expanded(native)).toContain("0 matches");
  const outside = {
    ...completed("search", "docs.search", { q: "needle" }),
    mcp: { server: "docs", tool: "search" },
  };
  expect(expanded(outside)).toContain("Output:");
});

it.each([
  {
    toolName: "Glob",
    input: { pattern: "**/*.ts", path: "apps/web" },
    inputText: "**/*.ts",
    emptySummary: "no files",
    emptyBody: "No files matched the pattern",
  },
  {
    toolName: "LS",
    input: { path: "apps/web/src" },
    inputText: "src",
    emptySummary: "empty",
    emptyBody: "Directory is empty",
  },
  {
    toolName: "BashOutput",
    input: { bash_id: "proc12345" },
    inputText: "proc12",
    emptySummary: "no output",
    emptyBody: "No new output from process",
  },
  {
    toolName: "WebSearch",
    input: { query: "tanstack query invalidation" },
    inputText: "tanstack query invalidation",
    emptySummary: null,
    emptyBody: "No results found",
  },
  {
    toolName: "WebFetch",
    input: { url: "https://example.com/docs" },
    inputText: "example.com",
    emptySummary: null,
    emptyBody: "No content returned",
  },
  {
    toolName: "ToolSearch",
    input: { query: "select:Read" },
    inputText: "select:Read",
    emptySummary: "0 tools",
    emptyBody: "No tools matched the query",
  },
] as const)(
  "never shows false empty outcomes while native $toolName is pending, and shows them once completed empty",
  ({ toolName, input, inputText, emptySummary, emptyBody }) => {
    const basePart: ToolPart = {
      ...completed(toolName, toolName, input, ""),
      mcp: undefined,
    };

    const pendingHtml = expanded({
      ...basePart,
      state: { status: "in_progress", input, time: { start: 1 } },
    });
    expect(pendingHtml).toContain(inputText);
    expect(pendingHtml).toContain("tool-loading-shimmer");
    expect(pendingHtml).not.toContain(emptyBody);
    if (emptySummary) {
      expect(pendingHtml).not.toContain(emptySummary);
    }

    const completedEmptyHtml = expanded(basePart);
    expect(completedEmptyHtml).toContain(inputText);
    expect(completedEmptyHtml).not.toContain("tool-loading-shimmer");
    expect(completedEmptyHtml).toContain(emptyBody);
    if (emptySummary) {
      expect(completedEmptyHtml).toContain(emptySummary);
    }
  }
);
