/**
 * Tool Registry Initialization
 *
 * Registers all tool renderers on app startup.
 * Import this file early in your app to ensure tools are registered.
 */

import { CreateBoardToolRenderer } from "./renderers/CreateBoardToolRenderer";
import { AskBotToolRenderer } from "./renderers/AskBotToolRenderer";
import {
  ArtifactTemplateToolRenderer,
  PublishArtifactToolRenderer,
} from "@/features/artifacts/ui/PublishArtifactToolRenderer";
import { toolRegistry } from "./ToolRegistry";
import {
  DefaultToolRenderer,
  EditToolRenderer,
  WriteToolRenderer,
  BashToolRenderer,
  ReadToolRenderer,
  GrepToolRenderer,
  TodoWriteToolRenderer,
  GlobToolRenderer,
  BashOutputToolRenderer,
  MultiEditToolRenderer,
  WebFetchToolRenderer,
  WebSearchToolRenderer,
  KillShellToolRenderer,
  TaskToolRenderer,
  LSToolRenderer,
  // Deus MCP — Browser automation
  BrowserShowToolRenderer,
  BrowserSnapshotToolRenderer,
  BrowserNavigateToolRenderer,
  BrowserNavigateBackToolRenderer,
  BrowserClickToolRenderer,
  BrowserTypeToolRenderer,
  BrowserPressKeyToolRenderer,
  BrowserHoverToolRenderer,
  BrowserSelectOptionToolRenderer,
  BrowserWaitForToolRenderer,
  BrowserBatchActionsToolRenderer,
  BrowserEvaluateToolRenderer,
  BrowserConsoleMessagesToolRenderer,
  BrowserScreenshotToolRenderer,
  BrowserNetworkRequestsToolRenderer,
  BrowserScrollToolRenderer,
  BrowserSetViewportToolRenderer,
  BrowserSetDeviceToolRenderer,
  BrowserSetMediaToolRenderer,
  // Tool discovery
  ToolSearchToolRenderer,
  // Plan mode lifecycle
  EnterPlanModeToolRenderer,
  ExitPlanModeToolRenderer,
  // Deus MCP — Workspace
  AskUserQuestionToolRenderer,
  GetWorkspaceDiffToolRenderer,
  DiffCommentToolRenderer,
  GetTerminalOutputToolRenderer,
  // Deus MCP — Recording
  RecordingStartToolRenderer,
  RecordingStopToolRenderer,
  // Deus MCP — Automations
  AutomationToolRenderer,
} from "./renderers";

// Idempotency guard - prevent double registration during HMR/dev
let __didRegisterTools = false;

/**
 * Initialize all tool renderers
 * Idempotent - safe to call multiple times
 */
export function registerAllTools() {
  if (__didRegisterTools) return;
  __didRegisterTools = true;

  // Set default renderer (fallback for unknown tools)
  toolRegistry.setDefault(DefaultToolRenderer);

  // Register specific tool renderers
  toolRegistry.register("Edit", EditToolRenderer);
  toolRegistry.register("Write", WriteToolRenderer);
  toolRegistry.register("Bash", BashToolRenderer);
  // A monitor keeps running. Its input shows the description and timeout alongside the command.
  toolRegistry.register("Monitor", DefaultToolRenderer);
  // The edit addresses a notebook cell. Its input identifies the cell and its source.
  toolRegistry.register("NotebookEdit", DefaultToolRenderer);
  toolRegistry.register("Read", ReadToolRenderer);
  toolRegistry.register("Grep", GrepToolRenderer);
  toolRegistry.register("TodoWrite", TodoWriteToolRenderer);
  toolRegistry.register("Glob", GlobToolRenderer);
  toolRegistry.register("BashOutput", BashOutputToolRenderer);
  toolRegistry.register("MultiEdit", MultiEditToolRenderer);
  toolRegistry.register("WebFetch", WebFetchToolRenderer);
  toolRegistry.register("WebSearch", WebSearchToolRenderer);
  toolRegistry.register("web_search", WebSearchToolRenderer); // Codex's, `{ query }` as Claude's
  toolRegistry.register("KillShell", KillShellToolRenderer);
  toolRegistry.register("Task", TaskToolRenderer);
  toolRegistry.register("Agent", TaskToolRenderer); // Claude SDK "Agent" = same as "Task"
  toolRegistry.register("LS", LSToolRenderer);

  // Tool discovery
  toolRegistry.register("ToolSearch", ToolSearchToolRenderer);

  // Plan mode lifecycle tools
  toolRegistry.register("EnterPlanMode", EnterPlanModeToolRenderer);
  toolRegistry.register("ExitPlanMode", ExitPlanModeToolRenderer);
  // Codex's plan: the engine's switch_mode part, `{ plan }` as Claude's.
  toolRegistry.register("plan", ExitPlanModeToolRenderer);

  // Deus MCP — Browser automation tools
  toolRegistry.register("BrowserShow", BrowserShowToolRenderer);
  toolRegistry.register("BrowserSnapshot", BrowserSnapshotToolRenderer);
  toolRegistry.register("BrowserNavigate", BrowserNavigateToolRenderer);
  toolRegistry.register("BrowserNavigateBack", BrowserNavigateBackToolRenderer);
  toolRegistry.register("BrowserClick", BrowserClickToolRenderer);
  toolRegistry.register("BrowserType", BrowserTypeToolRenderer);
  toolRegistry.register("BrowserPressKey", BrowserPressKeyToolRenderer);
  toolRegistry.register("BrowserHover", BrowserHoverToolRenderer);
  toolRegistry.register("BrowserSelectOption", BrowserSelectOptionToolRenderer);
  toolRegistry.register("BrowserWaitFor", BrowserWaitForToolRenderer);
  toolRegistry.register("BrowserBatchActions", BrowserBatchActionsToolRenderer);
  toolRegistry.register("BrowserEvaluate", BrowserEvaluateToolRenderer);
  toolRegistry.register("BrowserConsoleMessages", BrowserConsoleMessagesToolRenderer);
  toolRegistry.register("BrowserScreenshot", BrowserScreenshotToolRenderer);
  toolRegistry.register("BrowserNetworkRequests", BrowserNetworkRequestsToolRenderer);
  toolRegistry.register("BrowserScroll", BrowserScrollToolRenderer);
  toolRegistry.register("BrowserSetViewport", BrowserSetViewportToolRenderer);
  toolRegistry.register("BrowserSetDevice", BrowserSetDeviceToolRenderer);
  toolRegistry.register("BrowserSetMedia", BrowserSetMediaToolRenderer);

  // Deus MCP — Workspace tools
  toolRegistry.register("AskUserQuestion", AskUserQuestionToolRenderer);
  toolRegistry.register("GetWorkspaceDiff", GetWorkspaceDiffToolRenderer);
  toolRegistry.register("DiffComment", DiffCommentToolRenderer);
  toolRegistry.register("create_board", CreateBoardToolRenderer);
  toolRegistry.register("ask_bot", AskBotToolRenderer);
  toolRegistry.register("GetTerminalOutput", GetTerminalOutputToolRenderer);

  // Deus MCP — Recording tools
  toolRegistry.register("recording_start", RecordingStartToolRenderer);
  toolRegistry.register("recording_stop", RecordingStopToolRenderer);

  // Deus MCP — Automations (a card reads the tool's own name from its part)
  toolRegistry.register("automation_update", AutomationToolRenderer);

  // Deus MCP — Interactive Artifacts & Template Library
  toolRegistry.register("PublishArtifact", PublishArtifactToolRenderer);
  toolRegistry.register("ListArtifactTemplates", ArtifactTemplateToolRenderer);
  toolRegistry.register("GetArtifactTemplate", ArtifactTemplateToolRenderer);
  toolRegistry.register("SaveArtifactTemplate", ArtifactTemplateToolRenderer);
  toolRegistry.register("DeleteArtifactTemplate", ArtifactTemplateToolRenderer);
}

// Auto-initialize on import (idempotent)
registerAllTools();
