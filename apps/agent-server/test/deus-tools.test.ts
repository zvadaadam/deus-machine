import { describe, it, expect, vi, beforeEach } from "vitest";

// vi.hoisted ensures mockFrontendAPI is available when the vi.mock factory runs (local mock variable name kept for brevity)
const { mockFrontendAPI } = vi.hoisted(() => ({
  mockFrontendAPI: {
    hasAgentMessages: vi.fn(() => false),
    personStep: vi.fn(),
    requestDeviceOpen: vi.fn(),
    requestGetDiff: vi.fn(),
    requestDiffComment: vi.fn(),
    requestGetTerminalOutput: vi.fn(),
    requestArtifact: vi.fn(),
  },
}));
vi.mock("../host-link", () => ({
  HostRpc: mockFrontendAPI,
}));

import type { HostToolSource } from "@zvada/agent-server/core";
import { TELL_USER } from "@shared/agent-message";
import { DEUS_TOOLS_SERVER } from "@shared/mcp-servers";
import { deusTools } from "../agents/deus-tools";

const CALLER = {
  sessionId: "test-session-123",
  harness: "codex-app-server" as const,
  turnId: "turn",
  permissionMode: "default" as const,
};

type RegisteredTool = HostToolSource["tools"][number] & {
  handler: (
    args: Record<string, unknown>
  ) => Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>;
};

/** Each tool of the source by name, called as the engine calls it. */
function getRegisteredTools(source: HostToolSource): Record<string, RegisteredTool> {
  return Object.fromEntries(
    source.tools.map((tool) => [
      tool.name,
      {
        ...tool,
        handler: (args: Record<string, unknown>) =>
          source.call(tool.name, args, CALLER, new AbortController().signal) as Promise<{
            content: Array<{ type: "text"; text: string }>;
            isError?: boolean;
          }>,
      },
    ])
  );
}

describe("deusTools", () => {
  const SESSION_ID = "test-session-123";
  let server: HostToolSource;

  beforeEach(() => {
    vi.clearAllMocks();
    server = deusTools(SESSION_ID);
  });

  it("is one source the engine gives every harness, its arguments described in JSON Schema", async () => {
    expect(server.name).toBe(DEUS_TOOLS_SERVER);
    const diff = server.tools.find((tool) => tool.name === "GetWorkspaceDiff")!;
    expect(diff.description).toContain("path relative to the workspace, such as `src/index.ts`");
    expect(diff.inputSchema).toMatchObject({
      type: "object",
      properties: {
        file: {
          type: "string",
          description: expect.stringMatching(/relative to the workspace.*`src\/index\.ts`/),
        },
        stat: { type: "boolean" },
      },
    });
    expect(diff.inputSchema).not.toHaveProperty("$schema");
    const diffComment = server.tools.find((tool) => tool.name === "DiffComment")!;
    expect(diffComment.inputSchema).toMatchObject({
      properties: {
        comments: {
          items: {
            properties: {
              file: { type: "string", description: expect.stringContaining("Workspace-relative") },
            },
          },
        },
      },
    });
    // A call's arguments are checked before the tool runs.
    await expect(
      getRegisteredTools(server).GetWorkspaceDiff.handler({ stat: "yes" })
    ).rejects.toThrow();
    expect(mockFrontendAPI.requestGetDiff).not.toHaveBeenCalled();
  });

  it("registers all workspace + browser handoff + recording + artifact tools", () => {
    const tools = getRegisteredTools(server);
    const toolNames = Object.keys(tools);
    expect(toolNames).toHaveLength(18);
    expect(toolNames).toContain("DeviceOpen");
    expect(toolNames).not.toContain(TELL_USER);
    // Workspace tools (questions are Claude's own AskUserQuestion, through the engine)
    expect(toolNames).not.toContain("AskUserQuestion");
    expect(toolNames).toContain("GetWorkspaceDiff");
    expect(toolNames).toContain("DiffComment");
    expect(toolNames).toContain("GetTerminalOutput");
    // Automations
    expect(toolNames).toContain("automation_update");
    // Artifact tools
    expect(toolNames).toContain("PublishArtifact");
    expect(toolNames).toContain("ListArtifactTemplates");
    expect(toolNames).toContain("GetArtifactTemplate");
    expect(toolNames).toContain("SaveArtifactTemplate");
    expect(toolNames).toContain("DeleteArtifactTemplate");
    // Browser handoff tool only (driving uses the bundled locked `agent-browser` CLI)
    expect(toolNames).toContain("BrowserShow");
    for (const retired of [
      "BrowserSnapshot",
      "BrowserClick",
      "BrowserType",
      "BrowserNavigate",
      "BrowserWaitFor",
      "BrowserBatchActions",
      "BrowserEvaluate",
      "BrowserPressKey",
      "BrowserHover",
      "BrowserSelectOption",
      "BrowserNavigateBack",
      "BrowserConsoleMessages",
      "BrowserScreenshot",
      "BrowserNetworkRequests",
      "BrowserScroll",
      "BrowserSetViewport",
      "BrowserSetDevice",
      "BrowserSetMedia",
    ]) {
      expect(toolNames).not.toContain(retired);
    }
    // Read-only annotations for plan mode and Gemini
    for (const readOnlyName of [
      "BrowserShow",
      "PublishArtifact",
      "ListArtifactTemplates",
      "GetArtifactTemplate",
    ]) {
      expect(tools[readOnlyName].annotations).toMatchObject({ readOnly: true });
    }
    // Recording tools
    expect(toolNames).toContain("recording_start");
    expect(toolNames).toContain("recording_stop");
    expect(toolNames).toContain("recording_chapter");
    expect(toolNames).toContain("recording_status");
    expect(toolNames).toContain("recording_focus");
    expect(toolNames).toContain("recording_hold");
  });

  it("refuses a declared write by name in Plan mode and leaves unannotated tools alone", async () => {
    const plan = { ...CALLER, permissionMode: "plan" as const };
    const diff = server.tools.find((t) => t.name === "GetWorkspaceDiff")!;
    expect(diff.annotations).toBeUndefined();
    mockFrontendAPI.requestGetDiff.mockResolvedValue({ diff: "file" });
    await server.call(diff.name, {}, plan, new AbortController().signal);
    expect(mockFrontendAPI.requestGetDiff).toHaveBeenCalledOnce();
    Object.assign(diff, { annotations: { readOnly: false } });
    await expect(
      server.call(diff.name, {}, plan, new AbortController().signal)
    ).resolves.toMatchObject({
      isError: true,
      content: [{ text: expect.stringMatching(/Plan mode.*GetWorkspaceDiff/) }],
    });
    expect(mockFrontendAPI.requestGetDiff).toHaveBeenCalledOnce();
  });

  it("allows a step in Plan mode but never takes a label, URL or an unknown agent", async () => {
    const plan = { ...CALLER, permissionMode: "plan" as const };
    const ask = (input: Record<string, unknown>) =>
      server.call("PersonStep", input, plan, new AbortController().signal);
    for (const input of [
      { step: "other" },
      { step: "github", url: "https://example.org" },
      { step: "app", app: "linear", label: "Sign in here" },
      { step: "agent", agent: "other" },
      { step: "app" },
    ])
      await expect(ask(input)).resolves.toMatchObject({
        isError: true,
        content: [{ text: expect.stringContaining("claude-code") }],
      });
    expect(mockFrontendAPI.personStep).not.toHaveBeenCalled();
    mockFrontendAPI.personStep.mockResolvedValue({ text: "Shown" });
    for (const input of [
      { step: "github" },
      { step: "agent", agent: "gemini" },
      { step: "app", app: "linear" },
    ]) {
      await expect(ask(input)).resolves.toMatchObject({ content: [{ text: "Shown" }] });
      expect(mockFrontendAPI.personStep).toHaveBeenLastCalledWith(input);
    }
  });

  it("keeps DeviceOpen on the list and refuses a Plan call before reaching the host", async () => {
    const device = server.tools.find((t) => t.name === "DeviceOpen")!;
    expect(device.annotations?.readOnly).toBeFalsy();
    const signal = new AbortController().signal;
    await expect(
      server.call(device.name, {}, { ...CALLER, permissionMode: "plan" }, signal)
    ).resolves.toMatchObject({
      isError: true,
      content: [{ text: expect.stringMatching(/Plan mode.*DeviceOpen/) }],
    });
    await expect(server.call(device.name, { model: " " }, CALLER, signal)).rejects.toThrow();
    expect(mockFrontendAPI.requestDeviceOpen).not.toHaveBeenCalled();
    mockFrontendAPI.requestDeviceOpen.mockResolvedValueOnce("iPhone 17");
    expect(
      await server.call(device.name, { model: " iPhone 17 ", sessionId: "another" }, CALLER, signal)
    ).toEqual({ content: [{ type: "text", text: "iPhone 17" }] });
    expect(mockFrontendAPI.requestDeviceOpen).toHaveBeenCalledWith({
      sessionId: SESSION_ID,
      model: "iPhone 17",
      signal,
    });
    mockFrontendAPI.requestDeviceOpen.mockRejectedValueOnce(new Error("Choose a model."));
    expect(await server.call(device.name, {}, CALLER, signal)).toMatchObject({
      isError: true,
      content: [{ text: "Choose a model." }],
    });
  });

  it("adds just the read-only message tool and checks its Markdown before confirming the send", async () => {
    mockFrontendAPI.hasAgentMessages.mockReturnValueOnce(true);
    const enabled = deusTools(SESSION_ID);
    expect(enabled.tools.map((t) => t.name)).toEqual([
      ...server.tools.map((t) => t.name),
      TELL_USER,
    ]);
    expect(enabled.tools.find((t) => t.name === TELL_USER)).toMatchObject({
      description: expect.stringContaining(
        "Sub-agents report to their caller instead of calling it."
      ),
      annotations: { readOnly: true },
      inputSchema: {
        required: ["message"],
        properties: {
          message: {
            type: "string",
            pattern: "\\S",
            maxLength: 100_000,
            description: expect.stringContaining("Markdown"),
          },
        },
      },
    });
    const caller = { ...CALLER, permissionMode: "plan" as const };
    const signal = new AbortController().signal;
    await expect(
      enabled.call(TELL_USER, { message: "**Tests passed.**" }, caller, signal)
    ).resolves.toEqual({
      content: [{ type: "text", text: "Message sent." }],
    });
    await expect(enabled.call(TELL_USER, { message: "\n  " }, caller, signal)).rejects.toThrow();
    await expect(server.call(TELL_USER, { message: "Update" }, caller, signal)).rejects.toThrow(
      "No Deus tool"
    );
  });

  // ==========================================================================
  // GetWorkspaceDiff
  // ==========================================================================

  describe("GetWorkspaceDiff", () => {
    it("lists changed paths when called without a file or stat", async () => {
      mockFrontendAPI.requestGetDiff.mockResolvedValue({ diff: "file.ts\nother.ts" });

      const tool = getRegisteredTools(server)["GetWorkspaceDiff"];
      const result = await tool.handler({});

      expect(mockFrontendAPI.requestGetDiff).toHaveBeenCalledWith({
        sessionId: SESSION_ID,
        file: undefined,
        stat: undefined,
      });
      expect(tool.description).toContain("lists the changed paths");
      expect(result.content[0].text).toBe("file.ts\nother.ts");
    });

    it("passes stat parameter for stat output", async () => {
      mockFrontendAPI.requestGetDiff.mockResolvedValue({
        diff: " file.ts | 2 +-\n 1 file changed",
      });

      const tool = getRegisteredTools(server)["GetWorkspaceDiff"];
      await tool.handler({ stat: true });

      expect(mockFrontendAPI.requestGetDiff).toHaveBeenCalledWith({
        sessionId: SESSION_ID,
        file: undefined,
        stat: true,
      });
    });

    it("returns error message when diff fails", async () => {
      mockFrontendAPI.requestGetDiff.mockResolvedValue({
        error: "Git repository not found",
      });

      const tool = getRegisteredTools(server)["GetWorkspaceDiff"];
      const result = await tool.handler({});

      expect(result.content[0].text).toContain("Error getting diff");
      expect(result.content[0].text).toContain("Git repository not found");
    });

    it("returns 'No changes found' when diff is empty", async () => {
      mockFrontendAPI.requestGetDiff.mockResolvedValue({ diff: "" });

      const tool = getRegisteredTools(server)["GetWorkspaceDiff"];
      const result = await tool.handler({});

      expect(result.content[0].text).toBe("No changes found.");
    });
  });

  // ==========================================================================
  // DiffComment
  // ==========================================================================

  describe("DiffComment", () => {
    it("posts comments via EventBroadcaster", async () => {
      mockFrontendAPI.requestDiffComment.mockResolvedValue({ success: true });

      const comments = [
        { file: "src/index.ts", lineNumber: 10, body: "Fix this" },
        { file: "src/utils.ts", lineNumber: 25, body: "Consider refactoring" },
      ];

      const tool = getRegisteredTools(server)["DiffComment"];
      const result = await tool.handler({ comments });

      expect(mockFrontendAPI.requestDiffComment).toHaveBeenCalledWith({
        sessionId: SESSION_ID,
        comments,
      });
      expect(result.content[0].text).toContain("Posted 2 comment(s)");
    });

    it("returns failure message when posting fails", async () => {
      mockFrontendAPI.requestDiffComment.mockResolvedValue({ success: false });

      const tool = getRegisteredTools(server)["DiffComment"];
      const result = await tool.handler({
        comments: [{ file: "test.ts", lineNumber: 1, body: "test" }],
      });

      expect(result.content[0].text).toContain("Failed to post comments");
    });
  });

  // ==========================================================================
  // GetTerminalOutput
  // ==========================================================================

  describe("GetTerminalOutput", () => {
    it("returns terminal output with header", async () => {
      mockFrontendAPI.requestGetTerminalOutput.mockResolvedValue({
        output: "bun run test\n  PASS  src/test.ts",
        source: "terminal",
        isRunning: true,
      });

      const tool = getRegisteredTools(server)["GetTerminalOutput"];
      const result = await tool.handler({});

      expect(result.content[0].text).toContain("[Terminal - running]");
      expect(result.content[0].text).toContain("bun run test");
    });

    it("returns spotlight source label", async () => {
      mockFrontendAPI.requestGetTerminalOutput.mockResolvedValue({
        output: "test output",
        source: "spotlight",
        isRunning: false,
      });

      const tool = getRegisteredTools(server)["GetTerminalOutput"];
      const result = await tool.handler({ source: "spotlight" });

      expect(result.content[0].text).toContain("[Spotlight - stopped]");
    });

    it("returns run_script source label", async () => {
      mockFrontendAPI.requestGetTerminalOutput.mockResolvedValue({
        output: "server started",
        source: "run_script",
        isRunning: true,
      });

      const tool = getRegisteredTools(server)["GetTerminalOutput"];
      const result = await tool.handler({ source: "run_script" });

      expect(result.content[0].text).toContain("[Run script - running]");
    });

    it("handles no terminal output available", async () => {
      mockFrontendAPI.requestGetTerminalOutput.mockResolvedValue({
        source: "none",
      });

      const tool = getRegisteredTools(server)["GetTerminalOutput"];
      const result = await tool.handler({});

      expect(result.content[0].text).toContain("No terminal output available");
    });

    it("handles error from frontend", async () => {
      mockFrontendAPI.requestGetTerminalOutput.mockResolvedValue({
        error: "Terminal not found",
        source: "none",
      });

      const tool = getRegisteredTools(server)["GetTerminalOutput"];
      const result = await tool.handler({});

      expect(result.content[0].text).toContain("Error getting terminal output");
    });

    it("passes maxLines parameter", async () => {
      mockFrontendAPI.requestGetTerminalOutput.mockResolvedValue({
        output: "line 1",
        source: "terminal",
        isRunning: false,
      });

      const tool = getRegisteredTools(server)["GetTerminalOutput"];
      await tool.handler({ maxLines: 50 });

      expect(mockFrontendAPI.requestGetTerminalOutput).toHaveBeenCalledWith({
        sessionId: SESSION_ID,
        source: undefined,
        maxLines: 50,
      });
    });

    it("shows 'No output available yet' when source exists but output is empty", async () => {
      mockFrontendAPI.requestGetTerminalOutput.mockResolvedValue({
        output: "",
        source: "terminal",
        isRunning: true,
      });

      const tool = getRegisteredTools(server)["GetTerminalOutput"];
      const result = await tool.handler({});

      expect(result.content[0].text).toContain("No output available yet");
    });
  });

  // ==========================================================================
  // Artifact Tools
  // ==========================================================================

  describe("Artifact tools", () => {
    it("PublishArtifact forwards directory & template metadata to HostRpc.requestArtifact", async () => {
      mockFrontendAPI.requestArtifact.mockResolvedValue({
        id: "art_123",
        version: 2,
        title: "Perf Report",
        directory: "perf-report",
        embed: '<artifact id="art_123" version="2"></artifact>',
        warnings: [],
        unchanged: false,
      });

      const tool = getRegisteredTools(server)["PublishArtifact"];
      const res = await tool.handler({
        directory: "perf-report",
        template: "performance",
        templateVersion: 1,
      });

      expect(mockFrontendAPI.requestArtifact).toHaveBeenCalledWith({
        sessionId: SESSION_ID,
        mode: "publish",
        directory: "perf-report",
        template: "performance",
        templateVersion: 1,
      });
      expect(JSON.parse(res.content[0].text)).toMatchObject({
        id: "art_123",
        version: 2,
        embed: '<artifact id="art_123" version="2"></artifact>',
      });
    });

    it("SaveArtifactTemplate and DeleteArtifactTemplate forward payloads cleanly", async () => {
      mockFrontendAPI.requestArtifact.mockResolvedValueOnce({
        id: "sprint-summary",
        version: 1,
        source: "custom",
        htmlPath: "/tmp/sprint-summary/assets/index.html",
      });
      const saveTool = getRegisteredTools(server)["SaveArtifactTemplate"];
      const saved = await saveTool.handler({
        id: "sprint-summary",
        description: "Sprint summary report",
        instructions: "# Sprint\nKeep it concise.",
        html: "<!doctype html><html><body>Sprint</body></html>",
      });
      expect(mockFrontendAPI.requestArtifact).toHaveBeenLastCalledWith({
        sessionId: SESSION_ID,
        mode: "save_template",
        id: "sprint-summary",
        description: "Sprint summary report",
        instructions: "# Sprint\nKeep it concise.",
        html: "<!doctype html><html><body>Sprint</body></html>",
      });
      expect(saved.content[0].text).toContain("sprint-summary");

      mockFrontendAPI.requestArtifact.mockResolvedValueOnce({
        deleted: true,
        id: "sprint-summary",
      });
      const deleteTool = getRegisteredTools(server)["DeleteArtifactTemplate"];
      const deleted = await deleteTool.handler({ id: "sprint-summary" });
      expect(mockFrontendAPI.requestArtifact).toHaveBeenLastCalledWith({
        sessionId: SESSION_ID,
        mode: "delete_template",
        id: "sprint-summary",
      });
      expect(deleted.content[0].text).toContain("sprint-summary");
    });

    it("reports a failed artifact call as an error result", async () => {
      mockFrontendAPI.requestArtifact.mockRejectedValueOnce(
        new Error('Artifact template "nope" not found.')
      );
      const getTool = getRegisteredTools(server)["GetArtifactTemplate"];
      const res = await getTool.handler({ id: "nope" });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toBe('Artifact template "nope" not found.');
    });
  });
});
