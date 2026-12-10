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
1. Open the page (BrowserNavigate) or app first, then call recording_start (target "simulator" for the iOS Simulator).
2. Use the browser tools or agent-device normally. Every action is captured automatically; you never report coordinates.
3. Call recording_chapter at the start of each step ("Sign in", "Create a project").
4. Results that appear after an action are found and framed automatically. Use recording_focus (with an element ref) only to point at something specific the video should show.
5. Call recording_stop. Waiting time is sped up or cut, each action is framed, and your chapters carry over. Use preset "demo" for the shortest cut.

The recording stops itself after maxDurationSeconds (default 300). If recording_stop reports a failure, its hint says what to fix.
`;

const GEMINI_WAKEUP_GUARD = `
# Background Commands and Scheduled Wakeups

- Do not end your turn while a background command is running — wait for it synchronously (for example, with \`manage_task\`) before ending your turn, because ending your turn marks the chat idle in Deus.
- Do not use built-in \`schedule\` timers for work that calls \`deus_chat_tools\` on wakeup, because \`deus_chat_tools\` only answers during an active turn. Use Deus child sessions or \`automation_update\` for scheduled tasks instead.
`;

function buildArtifactsSection(): string {
  const templates = listArtifactTemplatesSync({ enabledOnly: true });
  const skillPath = ensureArtifactSkillFileSync();
  const skillHint = skillPath
    ? ` Before authoring a complex artifact, read Deus's full authoring guide at \`${skillPath}\`.`
    : "";
  const templateList =
    templates.length > 0
      ? `\nAvailable templates (\`GetArtifactTemplate\` returns a template's instructions and example \`htmlPath\`):\n` +
        templates.map((t) => `- ${t.id}: ${t.description}`).join("\n")
      : "";
  return `
# Interactive Artifacts

Deus can render rich, interactive HTML pages inline in chat and on boards (diagrams, UI prototypes, product/website mockups, performance reports, dashboards, option comparisons, slide decks, audits). Create one whenever the user asks for an artifact, mentions a template with \`@\`, or when an interactive visual explains your work better than text.

**How:**
1. Write \`.context/artifacts/<name>/index.html\` (optionally with sibling \`data.json\` read via \`import { artifact } from "deus"; const data = await artifact.data();\`, plus optional \`theme.css\` / \`tokens.css\`).
2. Call \`PublishArtifact\` with \`directory: "<name>"\` (and \`template\` / \`templateVersion\` if built from a template). Fix any returned \`warnings\`.
3. Put the returned \`embed\` tag (e.g. \`<artifact id="..." version="1"></artifact>\`) verbatim on its own line in your chat reply or board post so it renders live inline.

Artifacts have React 19 + \`esm.sh\` ES module imports available via importmap, inherit Deus's live light/dark theme tokens (\`--background\`, \`--card\`, \`--foreground\`, \`--muted-foreground\`, \`--border\`, \`--primary\`, \`--success\`, \`--warning\`, \`--info\`, \`--git-green\`, \`--git-red\`, \`--chart-1..5\`), and support inline \`<meta name="deus-embed-aspect" content="16:9|2:1|4:3|1:1">\`. Avoid network \`fetch()\` or non-\`esm.sh\` external scripts/images — pages run in a strict sandbox and can be downloaded or shared as standalone static web pages.${skillHint}${templateList}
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
