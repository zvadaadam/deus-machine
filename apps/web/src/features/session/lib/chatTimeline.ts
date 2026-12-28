/** Turns and their dividers, derived from the same rows for live events and history. */
import { match } from "ts-pattern";
import {
  agentActivity,
  groupIntoTurns,
  type AgentActivity,
} from "@zvada/agent-server/protocol/selectors";
import { echoMessageId } from "@zvada/agent-server/protocol/factories";
import type { QueuedMessages } from "@shared/api/sessions";
import { isBotAnswers } from "@shared/bot-messages";
import type { AgentHarness } from "@shared/enums";
import { canSwitchAgent, knownHarness } from "@shared/harnesses";
import type { ConversationState } from "@shared/protocol-types";
import { cn } from "@/shared/lib/utils";
import { conversationView } from "./conversationView";
import { readUserMessageContent } from "./userMessageContent";
import type { Compaction, Message, SessionTurn } from "../types";
import type { CloudEnvEntry } from "../store/cloudEnvStore";
import type { WorkspaceStart } from "@/features/workspace/lib/startState";

export type PendingMessageState = "steering" | "sending";

export type UserTurn = {
  type: "user";
  message: Message;
  messageIndex: number;
  agentSwitch?: { from: AgentHarness; to: AgentHarness };
  /** Present while an in-flight steer or sending queue row waits for its engine echo. */
  pending?: PendingMessageState;
  /** Image count carried on the queue summary before the echo's image parts arrive. */
  pendingImages?: number;
};

export type AssistantTurnData = {
  type: "assistant";
  turnId: string;
  record?: SessionTurn;
  messages: Message[];
  /** Only the final group of a settled turn carries its footer. */
  footerGroups?: Message[][];
  ended: boolean;
  afterUserId?: string;
  isStreaming: boolean;
  startedAt: string | null;
};

export type Turn = UserTurn | AssistantTurnData;

export type CompactionMarker = {
  type: "compaction";
  compaction: Compaction;
};

/** A run of cloud environment events (provision/wake/pause), anchored where
 *  they happened chronologically — after the send that triggered them, before
 *  the reply that followed. Ephemeral: sourced from the cloudEnv store, never
 *  persisted, gone on refresh. */
export type CloudEnvMarker = {
  type: "cloudEnv";
  entries: CloudEnvEntry[];
};

/** How the workspace this chat belongs to started: its steps and warnings.
 *  Under the first message of the chat the workspace started with (the one
 *  that asked for it), or first when nothing has been said. */
export type StartMarker = {
  type: "start";
  start: WorkspaceStart;
};

/** Deus's message with the answers of the bots this chat asked: one quiet line, not a bubble. */
export type BotAnswersMarker = {
  type: "botAnswers";
  message: Message;
};

export type ChatTimelineItem =
  | Turn
  | CompactionMarker
  | CloudEnvMarker
  | StartMarker
  | BotAnswersMarker;

/** Everything the chat needs to render one session's transcript. */
export interface ChatTimeline {
  /** Turns and compaction markers, in render order. */
  items: ChatTimelineItem[];
  /** The padding class for each slot, index-aligned with `items`. */
  spacings: string[];
  /** What the agent is doing right now — the activity indicator's variant. */
  activity: AgentActivity;
  openTurnId?: string;
  activeStartedAt: string | null;
  /** A prompt, empty transcript, or active turn without a streaming reply slot yet shows progress below the list. */
  awaitingReply: boolean;
}

export type PendingQueuedItem = Pick<
  QueuedMessages["items"][number],
  "id" | "text" | "images" | "state" | "origin" | "messageId"
>;
type ActivePendingItem = Omit<PendingQueuedItem, "state"> & { state: PendingMessageState };

export function pendingMessageId(
  row: Pick<PendingQueuedItem, "id" | "state" | "messageId">
): string {
  return row.messageId ?? (row.state === "sending" ? echoMessageId(row.id) : `pending:${row.id}`);
}

const EMPTY_PENDING_FALLBACKS: ReadonlyMap<string, PendingQueuedItem> = new Map();

export interface EntranceTracker {
  maxAnimatedIndex: number;
  firstTurnsRender: boolean;
  initialLoaded: boolean;
  prevFirstSeq: number | undefined;
  animatedIndices: Set<number>;
}

/**
 * Counter-based entrance tracker for transcript turns: suppresses initial load
 * (both cached and async `loading: true -> false`), skips older prepends, and
 * clamps when ephemeral pending bubbles leave the timeline so subsequent turns
 * still animate.
 */
export function createEntranceTracker(
  loading: boolean,
  initialMessageCount: number,
  firstSeq: number | undefined
): EntranceTracker {
  return {
    maxAnimatedIndex: -1,
    firstTurnsRender: true,
    initialLoaded: loading || initialMessageCount > 0,
    prevFirstSeq: firstSeq,
    animatedIndices: new Set(),
  };
}

export function shouldAnimateTurn(
  tracker: EntranceTracker,
  turnIndex: number,
  firstSeq: number | undefined
): boolean {
  const prependedOlder =
    tracker.prevFirstSeq !== undefined && firstSeq !== undefined && firstSeq < tracker.prevFirstSeq;
  const suppressingInitial = tracker.firstTurnsRender && tracker.initialLoaded;
  return (
    !prependedOlder &&
    ((!suppressingInitial && turnIndex > tracker.maxAnimatedIndex) ||
      tracker.animatedIndices.has(turnIndex))
  );
}

/** Commit one rendered timeline snapshot; returns newly animated indices to clear after moderate tempo. */
export function commitEntrance(
  tracker: EntranceTracker,
  loading: boolean,
  timelineLength: number,
  firstSeq: number | undefined
): number[] {
  if (loading) return [];
  const prevFirstSeq = tracker.prevFirstSeq;
  tracker.prevFirstSeq = firstSeq;
  const loadedOlder =
    prevFirstSeq !== undefined && firstSeq !== undefined && firstSeq < prevFirstSeq;

  if (tracker.firstTurnsRender) {
    tracker.firstTurnsRender = false;
    if (timelineLength === 0) {
      tracker.initialLoaded = false;
      return [];
    }
    if (tracker.initialLoaded) {
      tracker.maxAnimatedIndex = timelineLength - 1;
      return [];
    }
  }
  const newMax = timelineLength - 1;
  if (loadedOlder) {
    if (newMax > tracker.maxAnimatedIndex) tracker.maxAnimatedIndex = newMax;
    return [];
  }
  if (newMax < tracker.maxAnimatedIndex) {
    tracker.maxAnimatedIndex = newMax;
    for (const index of tracker.animatedIndices) {
      if (index > newMax) tracker.animatedIndices.delete(index);
    }
    return [];
  }
  if (newMax > tracker.maxAnimatedIndex) {
    const added: number[] = [];
    for (let i = tracker.maxAnimatedIndex + 1; i <= newMax; i++) {
      tracker.animatedIndices.add(i);
      added.push(i);
    }
    tracker.maxAnimatedIndex = newMax;
    return added;
  }
  return [];
}

/**
 * Rows → the timeline, in the four steps the component used to hold:
 * filter what renders, read it back as the engine's conversation, group it
 * into turns, splice the compactions in and pre-compute the spacing.
 */
export function buildChatTimeline(
  messages: Message[],
  compactions: readonly Compaction[],
  working: boolean,
  envEntries: readonly CloudEnvEntry[] = [],
  records: readonly SessionTurn[] = [],
  start?: WorkspaceStart,
  queuedItems: readonly PendingQueuedItem[] = [],
  pendingFallbacks: ReadonlyMap<string, PendingQueuedItem> = EMPTY_PENDING_FALLBACKS
): ChatTimeline {
  const rendered = renderableMessages(messages);
  const conversation = conversationView(
    rendered,
    working,
    records,
    messages.at(-1)?.turn_id ?? null
  );
  const openTurn = conversation.turns.find((turn) => turn.status === "active");
  const openTurnId = openTurn?.turnId;
  const grouped = groupTurns(conversation, rendered, records, openTurnId);
  const last = grouped.at(-1);
  // insertCompactions / insertCloudEnv return `grouped` directly when empty; copy before mutating.
  const items = [
    ...insertCloudEnv(insertCompactions(grouped, compactions, openTurnId), envEntries),
  ];
  // The message that asked for the workspace, then how the workspace started.
  // Another chat's message that is Deus's answers text is the bots' answers line.
  for (const [i, item] of items.entries())
    if (
      item.type === "user" &&
      item.message.origin?.kind === "session" &&
      isBotAnswers(readUserMessageContent(item.message).texts.join("\n"))
    )
      items[i] = { type: "botAnswers", message: item.message };

  const pendingById = new Map<string, ActivePendingItem>();
  for (const [id, row] of pendingFallbacks) {
    if (row.state === "waiting") continue;
    if (row.origin?.kind === "session" && isBotAnswers(row.text)) continue;
    pendingById.set(id, { ...row, state: row.state });
  }
  const activeQueued: Array<{ messageId: string; row: ActivePendingItem }> = [];
  for (const row of queuedItems) {
    if (row.state === "waiting") continue;
    if (row.origin?.kind === "session" && isBotAnswers(row.text)) continue;
    const activeRow: ActivePendingItem = { ...row, state: row.state };
    const messageId = pendingMessageId(activeRow);
    pendingById.set(messageId, activeRow);
    activeQueued.push({ messageId, row: activeRow });
  }

  // Keep fallback text/images visible if `message.started` created a `parts: []` user echo
  // before `message.part` arrived (avoids a 1-frame empty bubble flash during echo handoff).
  if (pendingById.size > 0) {
    for (const [i, item] of items.entries()) {
      if (item.type !== "user" || (item.message.parts && item.message.parts.length > 0)) continue;
      const fallback = pendingById.get(item.message.id);
      if (!fallback) continue;
      const sessionId = item.message.session_id;
      items[i] = {
        ...item,
        pending: fallback.state,
        ...(fallback.images > 0 && { pendingImages: fallback.images }),
        message: {
          ...item.message,
          ...(fallback.origin && !item.message.origin && { origin: fallback.origin }),
          parts: fallback.text
            ? [
                {
                  id: `${item.message.id}-0`,
                  sessionId,
                  messageId: item.message.id,
                  type: "text",
                  text: fallback.text,
                  state: "done",
                },
              ]
            : [],
        },
      };
    }
  }

  if (activeQueued.length > 0) {
    const existingIds = new Set(messages.map((message) => message.id));
    const sessionId = messages[0]?.session_id ?? "";
    for (const { messageId, row } of activeQueued) {
      if (existingIds.has(messageId)) continue;
      existingIds.add(messageId);
      const pendingTurn: UserTurn = {
        type: "user",
        messageIndex: -1,
        pending: row.state,
        ...(row.images > 0 && { pendingImages: row.images }),
        message: {
          id: messageId,
          session_id: sessionId,
          seq: 0,
          role: "user",
          turn_id: null,
          ...(row.origin && { origin: row.origin }),
          parts: row.text
            ? [
                {
                  id: `${messageId}-0`,
                  sessionId,
                  messageId,
                  type: "text",
                  text: row.text,
                  state: "done",
                },
              ]
            : [],
        },
      };
      // If `turn.started` already created an empty assistant placeholder for this sending turn,
      // place the pending user bubble right before it so it never jumps when the echo lands.
      const placeholderIndex =
        row.state === "sending"
          ? items.findIndex(
              (item) =>
                item.type === "assistant" &&
                item.messages.length === 0 &&
                !item.ended &&
                echoMessageId(item.turnId) === messageId
            )
          : -1;
      if (placeholderIndex >= 0) items.splice(placeholderIndex, 0, pendingTurn);
      else items.push(pendingTurn);
    }
  }

  if (start) {
    const asked = items[0]?.type === "user" ? 1 : 0;
    items.splice(asked, 0, { type: "start", start });
  }

  // Show the trailing progress slot when there is no assistant row at the end, or when
  // an active turn started off-page (e.g. unrendered shell/subagent row) behind an ended reply.
  // When no open turn exists (e.g. turn.ended landed before sessionStatus flipped to idle),
  // keep only the settled turn's footer.
  const awaitingReply =
    last?.type !== "assistant" || (openTurnId !== undefined && !last.isStreaming);

  return {
    items,
    spacings: items.map((item, i) =>
      turnSpacingClasses(item, items[i - 1] ?? null, items[i + 1] ?? null, i === 0)
    ),
    activity: agentActivity(conversation),
    openTurnId,
    activeStartedAt: turnStartedAt(rendered, openTurn),
    awaitingReply,
  };
}

function turnStartedAt(messages: Message[], turn?: SessionTurn): string | null {
  if (!turn) return null;
  if (turn.startedAt) return new Date(turn.startedAt).toISOString();
  return (
    messages.find((message) => message.turn_id === turn.turnId && message.role === "user")
      ?.sent_at ?? null
  );
}

/** Subagent children render nested under their Task tool block, never inline. */
function renderableMessages(messages: Message[]): Message[] {
  return messages.filter((message) => {
    if (message.parent_tool_call_id) return false;
    // User messages always render.
    if (message.role === "user") return true;
    // Assistant messages with parts render.
    if (message.parts && message.parts.length > 0) return true;
    // Empty shells carry no content. Turn records render their own outcomes.
    return false;
  });
}

/**
 * The one line a terminal stop reason owes the reader, or null when the turn
 * ended the ordinary way (`end_turn`) and needs no explanation.
 *
 * `cancelled` is deliberately absent: it has its own "Response stopped" badge,
 * read from the turn outcome. A failure notice remains in history after the
 * session moves on to a new turn. Stop reasons are an OPEN
 * vocabulary (protocol §3), so an unrecognized one falls through to null
 * rather than inventing copy for an outcome this build cannot interpret.
 */
export function turnStopNotice(reason: string | null | undefined): string | null {
  return match(reason)
    .with("error", () => "This turn failed.")
    .with("refusal", () => "The model declined to continue this response.")
    .with(
      "max_turn_requests",
      () => "The agent hit its request limit for this turn — send a follow-up to continue."
    )
    .with("max_tokens", () => "The response hit the model's output limit and was truncated.")
    .otherwise(() => null);
}

/**
 * Group consecutive messages into turns.
 *
 * The boundaries are the engine's: a run breaks when the speaker or the turn
 * changes. A steer can split the assistant's reply. Only the last group
 * streams, and only the end of the reply shows the turn's footer.
 *
 * The groups come back in order, so each is a contiguous SLICE of `rendered`
 * and the rows themselves never round-trip through the projection.
 */
function groupTurns(
  conversation: ConversationState,
  rendered: Message[],
  records: readonly SessionTurn[],
  openTurnId?: string
): Turn[] {
  const unplaced = new Map(records.map((record) => [record.turnId, record]));
  const turns: Turn[] = [];
  const splitReplies = new Map<string, Message[][]>();
  let index = 0;
  let user: Message | undefined;
  let previousAgent: AgentHarness | undefined;
  let startedAt: string | null = null;

  for (const group of groupIntoTurns(conversation)) {
    const start = index;
    index += group.entries.length;
    const slice = rendered.slice(start, index);

    if (group.role === "user") {
      slice.forEach((message, offset) => {
        if (!message.turn_id || message.turn_id !== user?.turn_id)
          startedAt = message.sent_at ?? null;
        user = message;
        const row: UserTurn = { type: "user", message, messageIndex: start + offset };
        const agent =
          message.turn_id && knownHarness(unplaced.get(message.turn_id)?.execution?.harness);
        if (agent) {
          if (previousAgent && canSwitchAgent(previousAgent, agent))
            row.agentSwitch = { from: previousAgent, to: agent };
          previousAgent = agent;
        }
        turns.push(row);
      });
      continue;
    }

    const continues = !!group.turnId && rendered[index]?.turn_id === group.turnId;
    const earlier = splitReplies.get(group.turnId);
    if (earlier) earlier.push(slice);
    else if (continues) splitReplies.set(group.turnId, [slice]);
    const record = continues ? undefined : unplaced.get(group.turnId);
    if (record) unplaced.delete(group.turnId);
    turns.push({
      type: "assistant",
      turnId: group.turnId,
      record,
      messages: slice,
      ended: group.turnId !== openTurnId,
      footerGroups: !continues && group.turnId !== openTurnId ? (earlier ?? [slice]) : undefined,
      afterUserId: user?.turn_id === group.turnId ? user.id : undefined,
      isStreaming: false,
      startedAt,
    });
  }

  // Reserve the same reply row before the first part and after a wordless end.
  for (const record of unplaced.values()) {
    const ended = record.endedAt !== undefined || !!record.stopReason;
    if (!ended && record.turnId !== openTurnId) continue;
    let anchor = turns.findLastIndex(
      (item) => item.type === "user" && item.message.turn_id === record.turnId
    );
    const lastUser = turns[anchor];
    if (anchor === -1 && !ended) anchor = turns.length - 1;
    else if (anchor === -1) {
      const at = record.startedAt ?? record.endedAt;
      if (at !== undefined) anchor = turns.findLastIndex((item) => itemEndTime(item) <= at);
    }
    const earlier = splitReplies.get(record.turnId);
    turns.splice(anchor + 1, 0, {
      type: "assistant",
      turnId: record.turnId,
      record,
      messages: [],
      ended,
      footerGroups: ended ? (earlier ?? [[]]) : undefined,
      afterUserId: lastUser?.type === "user" ? lastUser.message.id : undefined,
      isStreaming: false,
      startedAt: turnStartedAt(rendered, record),
    });
  }
  const last = turns.at(-1);
  if (last?.type === "assistant") last.isStreaming = last.turnId === openTurnId;
  return turns;
}

const USER_PADDING_CLASS = "pb-8";
const TIGHT_PADDING_CLASS = "pb-1";

/**
 * Spacing between turns, as PADDING rather than margin.
 *
 * Virtual items are absolutely positioned, so margins do not affect layout.
 * Padding is included in getBoundingClientRect().height, which is what the
 * virtualizer's measureElement reads — and it has to be pre-computed per index
 * because the virtualizer skips off-screen items, so a turn cannot ask its DOM
 * neighbours who they are.
 */
function turnSpacingClasses(
  turn: ChatTimelineItem,
  prevTurn: ChatTimelineItem | null,
  nextTurn: ChatTimelineItem | null,
  isFirst: boolean
): string {
  // A bots' answers line reads as the next row of the turn above it, close to the reply below.
  if (turn.type === "botAnswers") return cn(isFirst ? "pt-1" : "pt-0", TIGHT_PADDING_CLASS);
  const isUser = turn.type === "user";

  const topClass = (() => {
    // Compaction divider: breathing room on both sides, it IS the seam.
    if (turn.type === "compaction") return isFirst ? "pt-6" : "pt-4";

    // Env group: tight under the user send that triggered it, a small gap
    // elsewhere (top of an empty-ish chat, after a finished reply).
    if (turn.type === "cloudEnv" || turn.type === "start") {
      if (isFirst) return "pt-2";
      return prevTurn?.type === "user" ? "pt-0" : "pt-2";
    }

    if (isUser) {
      if (isFirst) return "pt-8";
      if (prevTurn?.type === "user") return "pt-0";
      if (prevTurn?.type === "compaction") return "pt-4";
      return "pt-8";
    }

    // Assistant turn
    if (isFirst) return "pt-1";
    if (prevTurn?.type === "compaction") return "pt-2";
    if (prevTurn?.type === "cloudEnv" || prevTurn?.type === "start") return "pt-2";
    return "pt-0";
  })();

  const bottomClass = (() => {
    if (turn.type === "compaction") return "pb-0";
    if (turn.type === "cloudEnv" || turn.type === "start") return "pb-0";
    if (isUser) {
      if (nextTurn?.type === "user" && !nextTurn.agentSwitch) {
        if (turn.pending) return "pb-3";
        if (nextTurn.pending) return "pb-2";
        return TIGHT_PADDING_CLASS;
      }
      return USER_PADDING_CLASS;
    }
    // Assistant turn
    if (nextTurn?.type === "user") return "pb-0";
    if (nextTurn) return TIGHT_PADDING_CLASS;
    return "pb-0";
  })();

  return cn(topClass, bottomClass);
}

/** Completed compactions follow their settled turn. Until then, work keeps streaming. */
export function insertCompactions(
  turns: Turn[],
  compactions: readonly Compaction[],
  activeTurnId?: string
): ChatTimelineItem[] {
  if (compactions.length === 0) return turns;

  // Turn index each `turn_id` last appears at, and when each turn ended.
  const anchorByTurnId = new Map<string, number>();
  const turnEndedAt: number[] = [];
  turns.forEach((turn, index) => {
    if (turn.type === "assistant") anchorByTurnId.set(turn.turnId, index);
    for (const message of turn.type === "user" ? [turn.message] : turn.messages) {
      if (message.turn_id) anchorByTurnId.set(message.turn_id, index);
    }
    turnEndedAt.push(itemEndTime(turn));
  });

  // Turn index → markers emitted after it. -1 means "above the first turn".
  const afterTurn = new Map<number, Compaction[]>();
  for (const compaction of [...compactions].sort(byCreatedAt)) {
    if (compaction.status === "cancelled") continue;
    if (compaction.status === "completed" && compaction.turn_id === activeTurnId) continue;
    const anchor =
      anchorByTurnId.get(compaction.turn_id) ?? fallbackAnchor(turnEndedAt, compaction);
    const bucket = afterTurn.get(anchor);
    if (bucket) bucket.push(compaction);
    else afterTurn.set(anchor, [compaction]);
  }
  if (afterTurn.size === 0) return turns;

  const timeline: ChatTimelineItem[] = [];
  const emit = (index: number) => {
    for (const compaction of afterTurn.get(index) ?? [])
      timeline.push({ type: "compaction", compaction });
  };

  emit(-1);
  turns.forEach((turn, index) => {
    timeline.push(turn);
    emit(index);
  });
  return timeline;
}

/**
 * Splice cloud environment event runs in by TIME: an entry belongs after the
 * last turn that finished before it arrived — the send that woke the sandbox,
 * not the reply that followed. Entries sharing an anchor render as ONE
 * collapsible group. Env timestamps are local arrival clocks and message times
 * are DB clocks — same machine, so ordering holds.
 *
 * An entry older than every turn is the computer being provisioned for a chat
 * whose first message was still waiting for it. It reads the way a wake does,
 * the message and then the setup it asked for: under the first message, or
 * first in a chat with nothing said yet. Never dropped.
 */
export function insertCloudEnv(
  items: ChatTimelineItem[],
  entries: readonly CloudEnvEntry[]
): ChatTimelineItem[] {
  if (entries.length === 0) return items;

  const itemEndedAt = items.map(itemEndTime);

  const afterItem = new Map<number, CloudEnvEntry[]>();
  for (const entry of entries) {
    let anchor = -1;
    for (let index = 0; index < itemEndedAt.length; index++) {
      const endedAt = itemEndedAt[index];
      if (Number.isFinite(endedAt) && endedAt <= entry.at) anchor = index;
    }
    const bucket = afterItem.get(anchor);
    if (bucket) bucket.push(entry);
    else afterItem.set(anchor, [entry]);
  }

  const timeline: ChatTimelineItem[] = [];
  const emit = (index: number) => {
    const bucket = afterItem.get(index);
    if (bucket) timeline.push({ type: "cloudEnv", entries: bucket });
  };

  const beforeAnyTurn = afterItem.get(-1);
  if (beforeAnyTurn && items[0]?.type === "user") {
    afterItem.delete(-1);
    afterItem.set(0, [...beforeAnyTurn, ...(afterItem.get(0) ?? [])]);
  }

  emit(-1);
  items.forEach((item, index) => {
    timeline.push(item);
    emit(index);
  });
  return timeline;
}

/** When an item "ended": the max sent_at across its messages. NaN for
 *  markers (they carry no message clock) and for turns with no timestamps —
 *  time-anchoring passes skip NaN slots. */
function itemEndTime(item: ChatTimelineItem): number {
  if (item.type === "compaction" || item.type === "cloudEnv" || item.type === "start")
    return Number.NaN;
  let endedAt = item.type === "assistant" ? (item.record?.endedAt ?? Number.NaN) : Number.NaN;
  for (const message of item.type === "assistant" ? item.messages : [item.message]) {
    const sentAt = message.sent_at ? Date.parse(message.sent_at) : Number.NaN;
    if (Number.isFinite(sentAt))
      endedAt = Number.isFinite(endedAt) ? Math.max(endedAt, sentAt) : sentAt;
  }
  return endedAt;
}

function byCreatedAt(a: Compaction, b: Compaction): number {
  return a.created_at.localeCompare(b.created_at);
}

function fallbackAnchor(turnEndedAt: readonly number[], compaction: Compaction): number {
  const createdAt = Date.parse(compaction.created_at);
  if (!Number.isFinite(createdAt)) return turnEndedAt.length - 1;

  let anchor = -1;
  for (let index = 0; index < turnEndedAt.length; index++) {
    const endedAt = turnEndedAt[index];
    if (Number.isFinite(endedAt) && endedAt <= createdAt) anchor = index;
  }
  return anchor;
}

/**
 * The chip's one line. `status` is an OPEN enum (protocol §3), so unknown
 * values read as the completed case rather than rendering nothing.
 */
export function compactionLabel(compaction: Compaction): string {
  return match(compaction.status)
    .with("in_progress", () => "Compacting")
    .with("failed", () => "Compaction failed")
    .otherwise(() => (compaction.trigger === "auto" ? "Auto-compacted" : "Compacted"));
}

/** "78k → 31k tokens" — the muted suffix, or null when the engine didn't report. */
export function compactionTokenLabel(compaction: Compaction): string | null {
  const { pre_tokens: pre, post_tokens: post } = compaction;
  if (pre == null || post == null) return null;
  return `${formatTokens(pre)} → ${formatTokens(post)} tokens`;
}

function formatTokens(count: number): string {
  if (count < 1_000) return `${count}`;
  if (count < 1_000_000) return `${Math.round(count / 1_000)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}
