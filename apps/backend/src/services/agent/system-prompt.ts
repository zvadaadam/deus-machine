// backend/src/services/agent/system-prompt.ts
// The deus system-prompt append, fed to the embedded engine as
// RunConfig.systemPromptAppend: workspace context, the screen-recording
// tool briefing, and harness-scoped lifecycle guidance.

import type { AgentHarness } from "@shared/enums";
import { ensureArtifactSkillFileSync, listArtifactTemplatesSync } from "../artifacts/templates";
import {
  AGENT_MESSAGES,
  buildWorkspaceContext,
  type WorkspaceContextOptions,
  type WorkspaceDevice,
  type WorkspaceSetup,
} from "./workspace-context";

const FALLBACK_CONTEXT =
  "You are working inside Deus, a desktop app that orchestrates multiple AI coding agents in parallel.";

const SCREEN_RECORDING = `
# Screen Recording

You have screen recording tools available directly — just call them, do NOT search for them with ToolSearch: recording_start, recording_chapter, recording_focus, recording_hold, recording_status, recording_stop.

**When to record:** after completing a feature, bug fix, or PR with something visible, record a short walkthrough of the result. Record the deliberate demo, not the investigation.

**How:**
1. Open the page (\`agent-browser open <url>\`) or app first, then call recording_start (target "simulator" for the iOS Simulator).
2. Use \`agent-browser\` or \`agent-device\` normally. Every action is captured automatically; you never report coordinates.
3. Call recording_chapter at the start of each step ("Sign in", "Create a project").
4. Results that appear after an action are found and framed automatically. Use recording_focus (with an element ref) only to point at something specific the video should show.
5. Call recording_stop. Use preset "demo" for the shortest cut. If the result includes nextCall, call recording_status with nextCall.arguments. Repeat while nextCall is present. The same bundlePath works after reconnecting.
6. Only present the video once outputPath is available. If video.status is "failed" or "cancelled", report the reason. A completed capture can still be rendering.

The recording stops itself after maxDurationSeconds (default 300). If recording_stop reports a failure, its hint says what to fix.
`;

const GEMINI_WAKEUP_GUARD = `
# Background Commands and Scheduled Wakeups

- Do not end your turn while a background command is running — wait for it synchronously (for example, with \`manage_task\`) before ending your turn, because ending your turn marks the chat idle in Deus.
- Do not use built-in \`schedule\` timers for work that calls \`deus_chat_tools\` on wakeup, because \`deus_chat_tools\` only answers during an active turn. Use Deus child sessions or \`automation_update\` for scheduled tasks instead.
`;

function buildArtifactsSection(): string {
  const templates = listArtifactTemplatesSync({ enabledOnly: true });
  const guide = ensureArtifactSkillFileSync();
  const readGuide = guide
    ? ` Read the guide at \`${guide}\` before you write one: it covers data, libraries, the theme and what the page's sandbox blocks.`
    : "";
  const templateList =
    templates.length > 0
      ? `\nTemplates (\`GetArtifactTemplate\` returns one's instructions and example page):\n` +
        templates.map((t) => `- ${t.id}: ${t.description}`).join("\n")
      : "";
  return `
# Artifacts

An artifact is an HTML page Deus shows inline in chats and on boards: a diagram, report, prototype, dashboard, comparison or slide deck. Make one when the person asks for it or mentions a template with \`@\`, or when a page would explain your work better than words. In short: write \`.context/artifacts/<name>/index.html\`, call \`PublishArtifact\` with \`directory: "<name>"\`, and put the \`embed\` it returns on its own line in your reply.${readGuide}${templateList}
`;
}

export function buildSystemPromptAppend(
  agentMessages: boolean,
  cwd?: string,
  device?: WorkspaceDevice | null,
  setup?: WorkspaceSetup | null,
  contextOptions?: WorkspaceContextOptions,
  agentHarness?: AgentHarness
): string {
  const workspaceContext =
    buildWorkspaceContext(cwd, device, setup, contextOptions) || FALLBACK_CONTEXT;
  const harnessGuidance = agentHarness === "gemini" ? GEMINI_WAKEUP_GUARD : "";
  const artifactsSection = buildArtifactsSection();
  return `${workspaceContext}\n${artifactsSection}\n${SCREEN_RECORDING}${harnessGuidance}${agentMessages ? AGENT_MESSAGES : ""}`.trim();
}
