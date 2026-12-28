// What an agent is told that can change inside its conversation: the workspace's setup, the Device
// tab, titles, templates, folders and bot rules. `config.systemPromptAppend` must stay the same for a
// whole conversation, so these go into a turn's input as one note, and only what is new or changed.
//
// The note is the first part of the input. Claude Code reads a `/command` and an `@file` only in the
// last text part, so the person's words come after it. The part is marked, the engine's echo keeps
// the mark, and `fromEngine` takes the note out before the transcript is folded, stored or sent.
// A lost answer, a replay or a restart therefore cannot show it as the person's words.

import { randomUUID } from "node:crypto";
import {
  echoPartId,
  inputToText,
  META_KEYS,
  type AgentInput,
  type TextPartInput,
} from "@zvada/agent-server/protocol";
import { isUnknownEvent, type DecodedWireEventEnvelope } from "@shared/protocol-types";
import {
  getEnabledArtifactTemplateBriefSync,
  listArtifactTemplatesSync,
} from "../artifacts/templates";
import {
  deviceInstructions,
  directoryInstructions,
  renameInstructions,
  setupInstructions,
  type WorkspaceDevice,
  type WorkspaceSetup,
} from "./workspace-context";

export interface TurnFacts {
  /** The displayed device, or the workspace's own simulator when none is shown. */
  device?: WorkspaceDevice | null;
  setup?: WorkspaceSetup | null;
  /** Whether the chat's workspace already has a non-empty title. */
  workspaceHasTitle?: boolean;
  /** Folders beside `cwd` the agent may also edit (a bot's own folder, in its chats). */
  additionalDirectories?: string[];
  /** A bot's chat: it renames nothing, so it is not told to. */
  botChat?: boolean;
  /** Who a bot is and its rules, in its chat; how to ask bots, in a chat that can. */
  botInstructions?: string;
}

interface ContextItem {
  key: string;
  /** What holds now; empty when nothing does. */
  text: string;
  /** Said in its place once it no longer holds. */
  gone?: string;
}

const contextItems = (facts: TurnFacts): ContextItem[] => [
  {
    key: "setup",
    text: setupInstructions(facts.setup),
    gone: "Workspace setup is not running and has not failed.",
  },
  {
    key: "device",
    text: deviceInstructions(facts.device),
    gone: "This workspace's Device tab shows no device. No workspace simulator is assigned.",
  },
  { key: "rename", text: facts.botChat ? "" : renameInstructions(facts.workspaceHasTitle) },
  { key: "templates", text: templateList(), gone: "No artifact templates are enabled." },
  {
    key: "directories",
    text: directoryInstructions(facts.additionalDirectories),
    gone: "No folder outside this worktree is yours to edit.",
  },
  { key: "bots", text: facts.botInstructions ?? "", gone: "No bot rules apply in this chat." },
];

function templateList(): string {
  const templates = listArtifactTemplatesSync({ enabledOnly: true });
  if (templates.length === 0) return "";
  return (
    "Artifact templates (`GetArtifactTemplate` returns one's instructions and example page):\n" +
    templates.map((t) => `- ${t.id}: ${t.description}`).join("\n")
  );
}

/** The authoring brief of each enabled template a message names with `@`. It goes with that message only. */
function mentionedTemplates(input: AgentInput): string {
  const mentions = inputToText(input).matchAll(/(?:^|[\s(])@([a-z0-9][a-z0-9-]{0,63})\b/gi);
  const ids = Array.from(mentions, (match) => match[1]!.toLowerCase());
  const briefs = [...new Set(ids)].flatMap((id) => getEnabledArtifactTemplateBriefSync(id) ?? []);
  if (briefs.length === 0) return "";
  const sections = briefs.map(
    (tpl) =>
      `## @${tpl.id} (v${tpl.version})\n` +
      `Summary: ${tpl.description}\n` +
      `Call \`GetArtifactTemplate(id: "${tpl.id}")\` to read its starter \`htmlPath\`, adapt it into \`.context/artifacts/<dir>/index.html\`, then call \`PublishArtifact(directory: "<dir>", template: "${tpl.id}", templateVersion: ${tpl.version})\` and embed the returned \`<artifact>\` tag in your reply.\n\n` +
      `Template instructions:\n${tpl.instructions}`
  );
  return `# Mentioned Artifact Templates\nThe user explicitly referenced the following artifact template(s) with \`@\`. Follow them:\n\n${sections.join("\n\n")}`;
}

/** Each item's text by key. */
type Told = Record<string, string>;
interface Chat {
  /** What the agent was last told. Absent when this process does not know. */
  told?: Told;
  /** What the last note told it, until the agent speaks in that note's turn. */
  carried?: { turnId: string; told: Told };
  /** The echo message whose note was taken out. */
  echo?: string;
}
const chats = new Map<string, Chat>();

function chatOf(sessionId: string): Chat {
  let chat = chats.get(sessionId);
  if (!chat) chats.set(sessionId, (chat = {}));
  return chat;
}

/** Tests and shutdown: what a restart forgets. */
export const forgetTurnContext = () => chats.clear();

// A message can arrive as parts with marks of its own (`toEngineInput`). This process's mark cannot be
// guessed, so nobody can send words the transcript hides. The engine's turns end with the process too.
const MARK = `deus-context:${randomUUID()}`;

const isNote = (part: { _meta?: Record<string, unknown> }) => {
  const elements = part._meta?.[META_KEYS.elements];
  return Array.isArray(elements) && elements.some((element) => element?.placeholder === MARK);
};

function notePart(sections: string[]): TextPartInput {
  const text = `<deus-context>\nFrom Deus, not typed by the person. It replaces what Deus said before on the same subject.\n\n${sections.join("\n\n")}\n</deus-context>`;
  return {
    type: "text",
    text,
    elements: [{ byteRange: [0, Buffer.byteLength(text)], placeholder: MARK }],
  };
}

/**
 * A turn's input with Deus's note before it, or as it was when there is nothing to say.
 * `resumed` says whether the conversation has a history. What a history holds may be unknown here
 * (Deus restarted, it was compacted, a turn with a note ended before the agent spoke, so its note
 * may be there or not); then every item is said, gone ones too.
 */
export function withTurnContext(
  { sessionId, turnId, resumed }: { sessionId: string; turnId: string; resumed: boolean },
  input: AgentInput,
  facts: TurnFacts
): AgentInput {
  const chat = chatOf(sessionId);
  if (chat.carried) delete chat.told;
  delete chat.carried;
  // Undefined when the history is unknown: then everything is news.
  const known = resumed ? chat.told : {};
  const told: Told = {};
  const sections: string[] = [];
  for (const { key, text, gone } of contextItems(facts)) {
    told[key] = text;
    const isNews = known ? text !== (known[key] ?? "") : true;
    const say = text || gone;
    if (isNews && say) sections.push(say);
  }
  if (sections.length > 0) chat.carried = { turnId, told };
  // Nothing to say: the agent already holds this.
  else chat.told = told;

  const mentioned = mentionedTemplates(input);
  if (mentioned) sections.push(mentioned);
  if (sections.length === 0) return input;
  const parts = typeof input === "string" ? [{ type: "text" as const, text: input }] : input;
  return [notePart(sections), ...parts];
}

/**
 * An envelope as the rest of Deus reads it: undefined for the note, and the parts of the person's
 * message after it under the ids a window predicts for them (`createUserEchoParts`). It also learns
 * here what the agent has been told: a turn's note counts once the agent speaks in that turn, and
 * nothing does after a compaction or a resume that lost the conversation.
 */
export function fromEngine(
  envelope: DecodedWireEventEnvelope
): DecodedWireEventEnvelope | undefined {
  const { event, sessionId } = envelope;
  if (isUnknownEvent(event)) return envelope;
  const chat = chatOf(sessionId);
  if (event.type === "message.part") {
    if (isNote(event.part)) {
      chat.echo = event.messageId;
      return undefined;
    }
    if (chat.echo !== event.messageId) return envelope;
    const partIndex = event.partIndex - 1;
    const part = { ...event.part, id: echoPartId(event.turnId, partIndex) };
    return { ...envelope, event: { ...event, partIndex, part } };
  }
  if (
    event.type === "message.started" &&
    event.role === "assistant" &&
    event.turnId === chat.carried?.turnId
  ) {
    chat.told = chat.carried.told;
    delete chat.carried;
  } else if (
    (event.type === "session.compaction" && event.status === "completed") ||
    (event.type === "session.created" && event.resumed === false)
  ) {
    delete chat.told;
    delete chat.carried;
  }
  return envelope;
}
