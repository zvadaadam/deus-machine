/**
 * How a workspace's chat tabs follow its live chat list, as pure functions
 * (useChatTabs applies them): a chat that arrives (another chat or an agent
 * started it) becomes a tab unless the person closed it; one that leaves the
 * list (put away, deleted) leaves its tab and the closed list. Nothing
 * changed, the same arrays come back, so React sees no update.
 */

import { DEFAULT_AGENT_HARNESS } from "@shared/harnesses";
import { chatHasStarted } from "@shared/session";
import type { Session } from "@/features/session/types";
import type {
  ChatTab,
  ClosedSessionTab,
  PendingChatTab,
  SessionChatTab,
} from "@/features/session/ui/tabs";
import { isSessionChatTab } from "@/features/session/ui/tabs";
import type { ChatTabSequenceEntry } from "@/features/workspace/store/workspaceLayoutStore";

/**
 * A bot's chat in a workspace never opens a tab by itself (the asking chat's tray and Reopen reach
 * it), and takes no number: it is titled with the bot's name.
 */
const isBotChat = (session: Session) => !!session.bot_id;

export type ChatTabSequenceMap = Record<string, ChatTabSequenceEntry>;

export function chatSequenceMapsEqual(
  a: Readonly<ChatTabSequenceMap>,
  b: Readonly<ChatTabSequenceMap>
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    const entryA = a[key];
    const entryB = b[key];
    if (!entryB || entryA.harness !== entryB.harness || entryA.sequence !== entryB.sequence) {
      return false;
    }
  }
  return true;
}

/**
 * Single source of truth for per-harness chat tab `#N` sequence numbers across
 * all live sessions in a workspace (both open and closed tabs).
 *
 * - Existing assignments are preserved as long as the session is still live and
 *   its harness still matches, so drag-reordering, closing, switching workspaces,
 *   or reopening via link/menu never renumbers or collides.
 * - Unassigned started sessions receive the lowest unused positive integer for
 *   their harness, ordered by `preferredOrderIds` first and then `sessions`.
 */
export function resolveWorkspaceSequences(
  sessions: readonly Session[],
  preferredOrderIds: readonly string[],
  existing: Readonly<ChatTabSequenceMap> = {},
  knownTabs: readonly (ChatTab | ClosedSessionTab)[] = []
): ChatTabSequenceMap {
  const liveById = new Map(sessions.filter((s) => !isBotChat(s)).map((s) => [s.id, s]));
  const knownTabById = new Map<string, SessionChatTab | ClosedSessionTab>();
  for (const tab of knownTabs) {
    if ("sessionId" in tab && !knownTabById.has(tab.sessionId)) {
      knownTabById.set(tab.sessionId, tab);
    }
  }

  const orderedIds: string[] = [];
  const seenIds = new Set<string>();
  for (const id of preferredOrderIds) {
    if (liveById.has(id) && !seenIds.has(id)) {
      seenIds.add(id);
      orderedIds.push(id);
    }
  }
  for (const s of liveById.values()) {
    if (!seenIds.has(s.id)) {
      seenIds.add(s.id);
      orderedIds.push(s.id);
    }
  }

  const effective = new Map<string, { harness: string; started: boolean }>();
  for (const id of orderedIds) {
    const session = liveById.get(id)!;
    const knownTab = knownTabById.get(id);
    if (chatHasStarted(session)) {
      effective.set(id, { harness: session.agent_harness, started: true });
    } else if (knownTab?.hasStarted) {
      effective.set(id, { harness: knownTab.agentHarness, started: true });
    } else {
      effective.set(id, { harness: session.agent_harness, started: false });
    }
  }

  const usedByHarness = new Map<string, Set<number>>();
  const reserve = (harness: string, seq: number): boolean => {
    let set = usedByHarness.get(harness);
    if (!set) {
      set = new Set();
      usedByHarness.set(harness, set);
    }
    if (set.has(seq)) return false;
    set.add(seq);
    return true;
  };

  const next: ChatTabSequenceMap = {};

  // Pass 1: keep existing valid per-harness sequence assignments.
  for (const id of orderedIds) {
    const info = effective.get(id)!;
    if (!info.started) continue;
    const prev = existing[id];
    const knownTab = knownTabById.get(id);
    const candidate =
      prev && prev.harness === info.harness && Number.isInteger(prev.sequence) && prev.sequence >= 1
        ? prev.sequence
        : knownTab?.hasStarted &&
            knownTab.agentHarness === info.harness &&
            knownTab.sequence !== undefined
          ? knownTab.sequence
          : undefined;
    if (candidate !== undefined && reserve(info.harness, candidate)) {
      next[id] = { harness: info.harness, sequence: candidate };
    }
  }

  // Pass 2: assign the lowest unused positive integer for remaining started sessions.
  for (const id of orderedIds) {
    const info = effective.get(id)!;
    if (!info.started || next[id]) continue;
    let seq = 1;
    const used = usedByHarness.get(info.harness);
    while (used?.has(seq)) seq++;
    reserve(info.harness, seq);
    next[id] = { harness: info.harness, sequence: seq };
  }

  return chatSequenceMapsEqual(existing, next) ? (existing as ChatTabSequenceMap) : next;
}

export function getOpenSessionIds(tabs: ChatTab[]): Set<string> {
  const ids = new Set<string>();
  for (const tab of tabs) {
    if (isSessionChatTab(tab)) ids.add(tab.sessionId);
  }
  return ids;
}

export function createPendingTab(): PendingChatTab {
  return {
    kind: "pending",
    id: "tab-default",
    agentHarness: DEFAULT_AGENT_HARNESS,
    hasStarted: false,
  };
}

/** Build a tab from a session record. Sequence is computed externally. */
export function sessionToTab(session: Session, sequence: number): SessionChatTab {
  const hasStarted = chatHasStarted(session);
  return {
    kind: "session",
    id: `tab-${session.id}`,
    sessionId: session.id,
    sequence: hasStarted && !isBotChat(session) ? sequence : undefined,
    agentHarness: session.agent_harness,
    hasStarted,
    ...(session.bot_id && { botId: session.bot_id }),
    // Hydrated tabs let SessionComposer restore the model from recorded turns.
    // initialModel is reserved for an explicit choice when opening a new tab.
  };
}

/** Keep existing labels stable when chats start out of order or tabs close. */
export function nextChatSequence(
  tabs: readonly ChatTab[],
  agentHarness: string,
  preferred = 1,
  sequences?: Readonly<ChatTabSequenceMap>,
  forSessionId?: string
): number {
  const used = new Set<number>();
  if (sequences) {
    for (const [id, entry] of Object.entries(sequences)) {
      if (id !== forSessionId && entry.harness === agentHarness) {
        used.add(entry.sequence);
      }
    }
  }
  for (const tab of tabs) {
    if (
      tab.agentHarness === agentHarness &&
      tab.sequence !== undefined &&
      (!isSessionChatTab(tab) || tab.sessionId !== forSessionId)
    ) {
      used.add(tab.sequence);
    }
  }
  const ownSequence =
    forSessionId && sequences?.[forSessionId]?.harness === agentHarness
      ? sequences[forSessionId].sequence
      : preferred;
  let sequence = used.has(ownSequence) ? 1 : ownSequence;
  while (used.has(sequence)) sequence++;
  return sequence;
}

/** A tab for a chat that arrived, labelled after the workspace's unified sequences. */
export function arrivedTab(
  tabs: readonly ChatTab[],
  session: Session,
  sequences?: Readonly<ChatTabSequenceMap>
): SessionChatTab {
  const tab = sessionToTab(session, 1);
  if (tab.sequence !== undefined) {
    tab.sequence = nextChatSequence(tabs, session.agent_harness, 1, sequences, session.id);
  }
  return tab;
}

export interface TabsAndClosed {
  tabs: ChatTab[];
  closed: ClosedSessionTab[];
}

/**
 * The tabs and the closed list after a live update of the chat list, given
 * the chats seen before it. Returns the same arrays when nothing changed.
 */
export function reconcileLive(
  current: TabsAndClosed,
  sessions: readonly Session[],
  seen: ReadonlySet<string>,
  sequences?: Readonly<ChatTabSequenceMap>
): TabsAndClosed {
  const live = new Map(sessions.map((s) => [s.id, s]));
  const gone = new Set([...seen].filter((id) => !live.has(id)));
  const arrived = sessions.filter((s) => !seen.has(s.id) && !isBotChat(s));

  const closed = current.closed.some((c) => gone.has(c.sessionId))
    ? current.closed.filter((c) => !gone.has(c.sessionId))
    : current.closed;

  let tabs = current.tabs.filter((tab) => !isSessionChatTab(tab) || !gone.has(tab.sessionId));
  let changed = tabs.length !== current.tabs.length;
  // Admission settles the draft tab's agent before arrivals pick sequences, so an
  // arriving tab sees each open tab's final harness and matches `sequences`.
  tabs = [...tabs];
  tabs.forEach((tab, i) => {
    const session = isSessionChatTab(tab) ? live.get(tab.sessionId) : undefined;
    if (
      !session ||
      !chatHasStarted(session) ||
      (tab.hasStarted && tab.agentHarness === session.agent_harness)
    )
      return;
    changed = true;
    tabs[i] = {
      ...tab,
      hasStarted: true,
      initialModel: undefined,
      agentHarness: session.agent_harness,
      sequence: isBotChat(session)
        ? undefined
        : nextChatSequence(tabs, session.agent_harness, 1, sequences, session.id),
    };
  });
  const open = getOpenSessionIds(tabs);
  const closedIds = new Set(closed.map((c) => c.sessionId));
  for (const session of arrived) {
    if (open.has(session.id) || closedIds.has(session.id)) continue;
    changed = true;
    // The workspace's first chat arriving takes the place of the placeholder tab.
    const placeholder = tabs.findIndex((tab) => tab.kind === "pending");
    tabs =
      placeholder >= 0
        ? tabs.map((tab, i) => (i === placeholder ? arrivedTab(tabs, session, sequences) : tab))
        : [...tabs, arrivedTab(tabs, session, sequences)];
  }
  if (!changed) tabs = current.tabs;
  else if (tabs.length === 0) tabs = [createPendingTab()];
  return { tabs, closed };
}

/**
 * Chats to open as tabs when the view mounts: those that arrived while it
 * was not on screen (not among the chats it knew when it last saved). With
 * no saved knowledge (a layout from before it was kept), none: a chat the
 * person closed must not come back.
 */
export function arrivedWhileAway(
  sessions: readonly Session[],
  openIds: ReadonlySet<string>,
  known: readonly string[]
): Session[] {
  if (known.length === 0) return [];
  const knew = new Set(known);
  return sessions.filter((s) => !openIds.has(s.id) && !knew.has(s.id) && !isBotChat(s));
}
