// backend/src/services/agent/run-config.ts
// Build the standard-wire TurnStartParams (input + RunConfig) for a deus
// turn. This is the backend-side successor of the agent-server's per-turn
// config assembly: prompt → engine input conversion, thinking-level mapping,
// system-prompt append, resume plumbing.

import { parseAgentInput } from "@zvada/agent-server/protocol";
import type {
  AgentInput,
  McpServerConfig,
  Origin,
  TurnStartParams,
} from "@zvada/agent-server/protocol";
import type { AgentHarness } from "@shared/enums";
import type { ThinkingLevel, PermissionMode } from "@shared/protocol";
import { buildSystemPromptAppend } from "./system-prompt";
import type { WorkspaceDevice, WorkspaceSetup } from "./workspace-context";

/**
 * The composer speaks the canonical `PartInput` vocabulary: a text-only send is
 * a bare string (already an `AgentInput`), an attachment-bearing send is a
 * JSON-encoded `PartInput[]`. The parts themselves are the engine's own — the
 * schema decides whether they are valid, not a decoder in front of it.
 *
 * What is left here is not translation but DISAMBIGUATION, which the engine
 * cannot do for us: deus's wire carries the prompt as one `string`, so "a JSON
 * array of parts" and "prose that happens to start with `[`" arrive
 * identically. A markdown link (`[see this](…)`), a typed `[1, 2, 3]`, an
 * empty `[]` — each is text the user wants the model to read, and mangling it
 * into structured input (or refusing the send) is worse than sending it
 * verbatim. Only a `[`-prefixed value that parses as JSON AND validates as
 * `AgentInput` is treated as structured; everything else is the prompt.
 */
export function toEngineInput(prompt: string): AgentInput {
  if (!prompt.startsWith("[")) return prompt;
  let decoded: unknown;
  try {
    decoded = JSON.parse(prompt);
  } catch {
    return prompt;
  }
  // An empty array carries nothing; the literal "[]" is what the user typed.
  if (!Array.isArray(decoded) || decoded.length === 0) return prompt;
  try {
    return parseAgentInput(decoded);
  } catch (error) {
    // Logged, not swallowed: prose is the common case, but a composer bug that
    // emits almost-canonical parts would otherwise ship JSON to the model with
    // nothing written anywhere.
    console.warn(`[RunConfig] '['-prefixed prompt is not AgentInput, sending as text:`, error);
    return prompt;
  }
}

/**
 * Drop image parts for harnesses that can't accept them, replacing each with
 * an explicit marker so the model knows an attachment existed instead of it
 * vanishing silently. Keyed off the negotiated `capabilities.images`, never a
 * hardcoded harness list.
 */
export function withoutImageParts(input: AgentInput): AgentInput {
  if (typeof input === "string") return input;
  return input.map((part) =>
    part.type === "image"
      ? {
          type: "text" as const,
          text: "[attached image omitted — this model harness does not support image input]",
        }
      : part
  );
}

export interface DeusTurnOptions {
  cwd: string;
  agentMessages: boolean;
  toolInstructions?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  permissionMode?: PermissionMode;
  /** Native session id to resume (sessions.agent_session_id). */
  resume?: string;
  /** From the initialize handshake — whether this harness accepts image parts. */
  supportsImages?: boolean;
  /** The installed apps' MCP servers (services/integrations/runtime.ts). */
  mcpServers?: Record<string, McpServerConfig>;
  /** Extra env for the agent process (NO_PROXY past a proxy, for the app proxy). */
  env?: Record<string, string>;
  /** The device this workspace is showing when the turn starts. */
  device?: WorkspaceDevice | null;
  setup?: WorkspaceSetup | null;
  /** Whether the chat's workspace already has a non-empty title. */
  workspaceHasTitle?: boolean;
  /** The workspace's agent-device session (`agentDeviceFor`); the chat's id without one. */
  agentDeviceSession?: string;
  /** Who sent the message when not the person: set by the operator's host only, never a client. */
  origin?: Origin;
  /** Folders beside `cwd` the agent may also edit (a bot's own folder, in its chats). */
  additionalDirectories?: string[];
  /** A bot's chat: it renames nothing, so it is not told to. */
  botChat?: boolean;
}

/** Assemble the wire params for one turn (ids are minted by the caller). */
export function buildTurnStartParams(
  sessionId: string,
  turnId: string,
  agentHarness: AgentHarness,
  prompt: string,
  options: DeusTurnOptions
): TurnStartParams {
  const input = toEngineInput(prompt);
  // Deus runs with full access by default, like its cloud runtime.
  // Explicit modes (including the composer's plan mode) stay unchanged.
  const permissionMode = options.permissionMode ?? "bypass_permissions";
  return {
    sessionId,
    turnId,
    input: options.supportsImages ? input : withoutImageParts(input),
    ...(options.origin && options.origin.kind !== "person" ? { origin: options.origin } : {}),
    config: {
      harness: agentHarness,
      cwd: options.cwd,
      model: options.model,
      thinkingLevel: options.thinkingLevel,
      systemPromptAppend:
        buildSystemPromptAppend(
          options.agentMessages,
          options.cwd,
          options.device,
          options.setup,
          {
            workspaceHasTitle: options.workspaceHasTitle,
            canRename: !options.botChat && permissionMode !== "plan",
            additionalDirectories: options.additionalDirectories,
          },
          agentHarness
        ) + (options.toolInstructions ? "\n" + options.toolInstructions : ""),
      permissionMode,
      maxTurns: 1000,
      // The agent's questions reach the question card (the service answers
      // `elicitation.requested`), Claude's and Codex's alike.
      elicitation: true,
      resumeSessionId: options.resume,
      ...(options.additionalDirectories?.length
        ? { additionalDirectories: options.additionalDirectories }
        : {}),
      ...(options.mcpServers && Object.keys(options.mcpServers).length
        ? { mcpServers: options.mcpServers }
        : {}),
      // The workspace's agent-device session: every chat of it shares the
      // device, and a simulator recording joins it to see the agent's touches.
      env: { AGENT_DEVICE_SESSION: options.agentDeviceSession ?? sessionId, ...options.env },
    },
  };
}
