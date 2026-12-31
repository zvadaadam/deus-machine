import { useAgentInstall, useSettings } from "@/features/settings/api/settings.queries";
import { asksBy, useBots, useChatBots } from "@/features/bots/api";
import { BotIntro } from "@/features/bots/BotIntro";
import { BotAnswersRow } from "@/features/bots/BotLines";
import { ASKING_TOOL } from "../lib/assistantTurnContent";
import { toolCardName } from "@shared/mcp-servers";
import { useQueuedMessages, useSession } from "../api/session.queries";
import { echoMessageId } from "@zvada/agent-server/protocol/factories";
import { chatView } from "@/features/settings/lib/chatView";
import { tempo } from "@/shared/lib/tempo";
import { match } from "ts-pattern";
import type { Compaction, Message, SessionTurn, SessionStatus } from "@/shared/types";
import { ACTIVE_TURN_STATUSES, type WorkspaceKind } from "@shared/enums";
import { canRetryInNewChat, canRetry, newestTurn } from "@shared/session";
import { MessageItem } from "./MessageItem";
import { AgentSwitch } from "./AgentSwitch";
import { TurnFooterSlot } from "./TurnFooter";
import { AssistantTurn } from "./AssistantTurn";
import { CompactionChip } from "./CompactionChip";
import { WorkspaceEmptyState } from "./WorkspaceEmptyState";
import { Skeleton } from "@/components/ui/skeleton";
import { JumpToLatest } from "@/components/ui/jump-to-latest";
import { TriangleAlert, X } from "lucide-react";
import { cn } from "@/shared/lib/utils";
import { isCloudDirectWebMode } from "@/shared/config/webDirectMode";

import { useWorkingDuration } from "@/shared/hooks";
import { useAutoScroll } from "../hooks";
import { useTranscriptVirtualizer } from "../hooks/useTranscriptVirtualizer";
import { useCallback, useMemo, useRef, useEffect, useState } from "react";
import { AnimatePresence, m } from "framer-motion";
import { CircularPixelGrid } from "./CircularPixelGrid";
import { CloudEnvGroup, useCloudEnvEntries } from "./CloudEnvProgress";
import { WorkspaceStartGroup } from "./WorkspaceStartGroup";
import type { WorkspaceStart } from "@/features/workspace/lib/startState";
import {
  buildChatTimeline,
  commitEntrance,
  createEntranceTracker,
  pendingMessageId,
  shouldAnimateTurn,
  type ChatTimeline,
  type PendingQueuedItem,
} from "../lib/chatTimeline";
import { SessionErrorCard } from "./SessionErrorCard";

/** A chat whose bots read failed: no asks carried any of its messages. */
const NO_ASKS: never[] = [];

interface ChatProps {
  sessionId: string;
  messages: Message[];
  turns?: SessionTurn[];
  /** Positional compaction markers, spliced between the turns they belong to. */
  compactions?: Compaction[];
  loading: boolean;
  sessionStatus: SessionStatus;
  errorMessage?: string | null;
  /** Structured error category from classifyError (e.g. "auth", "rate_limit") */
  errorCategory?: string;
  agentMessages?: boolean;
  agentHarness?: string | null;
  onNewChat?: () => void;
  /** True when there are older messages beyond the loaded window */
  hasOlder?: boolean;
  /** True when a load-older request is in flight */
  loadingOlder?: boolean;
  /** Callback to load older messages (button-triggered) */
  onLoadOlder?: () => void;
  workspaceRepoName?: string | null;
  workspaceParentBranch?: string | null;
  /** How the workspace started, when this is the chat it started with. */
  workspaceStart?: WorkspaceStart;
  isFirstSession?: boolean;
  /** The harness answered `resumed: false` — this chat's context was lost. */
  contextLost?: boolean;
  onDismissContextLost?: () => void;
  /** Incremented by SessionPanel when the human clicks Send. */
  userSendCount?: number;
  /** Enables the ephemeral cloud environment progress stack (cloud lane). */
  workspaceId?: string | null;
  /** Cloud workspaces get sandbox copy in the empty state. */
  workspaceKind?: WorkspaceKind;
  onSendAgentMessage?: (text: string) => void;
  className?: string;
}

const NO_TURNS: SessionTurn[] = [];
const NO_COMPACTIONS: Compaction[] = [];

export function Chat({
  sessionId,
  messages,
  turns = NO_TURNS,
  compactions = NO_COMPACTIONS,
  loading,
  sessionStatus,
  errorMessage,
  errorCategory,
  agentHarness = null,
  agentMessages,
  onNewChat,
  hasOlder = false,
  loadingOlder = false,
  onLoadOlder,
  workspaceRepoName,
  workspaceParentBranch,
  workspaceStart,
  isFirstSession,
  contextLost = false,
  onDismissContextLost,
  userSendCount = 0,
  workspaceId,
  workspaceKind,
  onSendAgentMessage,
  className,
}: ChatProps) {
  // Chat owns its scroll behavior entirely — refs, hook, and button.
  const messagesContainerRef = useRef<HTMLDivElement>(null);

  const { data: settings } = useSettings();
  const view = chatView(settings);
  const directWeb = isCloudDirectWebMode();
  // A new chat opens a tab through the Mac backend, which the hosted web cannot reach.
  const openNewChat = directWeb ? undefined : onNewChat;
  const active = ACTIVE_TURN_STATUSES.includes(sessionStatus);
  const working = sessionStatus === "working";

  // --- Message entrance animation tracking ---
  // Single ref committed in useEffect so StrictMode double-renders read it purely.
  const entranceRef = useRef(createEntranceTracker(loading, messages.length, messages[0]?.seq));

  // Cloud setup story — spliced into the timeline chronologically (after the
  // send that triggered it, before the reply). Empty for local workspaces.
  const cloudEnvEntries = useCloudEnvEntries(workspaceId);
  const session = useSession(sessionId).data;
  const botId = session?.bot_id;
  // A bot's chat opens on the bot, while Bots is on.
  const bot = useBots().find((each) => each.slug === botId);
  const isCloud = (workspaceKind ?? session?.workspace_kind) === "cloud" || directWeb;
  const queuedData = useQueuedMessages(sessionId, !isCloud).data;
  const queuedItems = isCloud ? undefined : queuedData?.items;

  // Retain pending text/images across the 1-frame window where `message.started` inserts a
  // `parts: []` user echo and (for steers) `queuedMessages` clears before `message.part` arrives.
  const [retainedPending, setRetainedPending] = useState<{
    sessionId: string;
    entries: ReadonlyMap<string, PendingQueuedItem>;
  }>(() => ({ sessionId, entries: new Map() }));

  const pendingFallbacks = useMemo(() => {
    const next =
      retainedPending.sessionId === sessionId
        ? new Map(retainedPending.entries)
        : new Map<string, PendingQueuedItem>();
    const activeIds = new Set<string>();
    if (queuedItems) {
      for (const row of queuedItems) {
        if (row.state === "waiting") continue;
        const id = pendingMessageId(row);
        activeIds.add(id);
        next.set(id, row);
      }
    }
    const emptyEchoIds = new Set(
      messages
        .filter(
          (message) => message.role === "user" && (!message.parts || message.parts.length === 0)
        )
        .map((message) => message.id)
    );
    for (const id of next.keys()) {
      if (!activeIds.has(id) && !emptyEchoIds.has(id)) next.delete(id);
    }
    return next;
  }, [retainedPending, sessionId, queuedItems, messages]);

  const pendingChanged =
    retainedPending.sessionId !== sessionId ||
    retainedPending.entries.size !== pendingFallbacks.size ||
    Array.from(pendingFallbacks.entries()).some(
      ([id, row]) => retainedPending.entries.get(id) !== row
    );
  if (pendingChanged) {
    setRetainedPending({ sessionId, entries: pendingFallbacks });
  }

  // Everything derived from the rows: which ones render, the turns they group
  // into, the compaction markers between them, each slot's padding, and what
  // the agent is doing. All pure — see `lib/chatTimeline`.
  const {
    items: timeline,
    spacings: turnSpacings,
    activity,
    activeStartedAt,
    openTurnId,
    awaitingReply,
  } = useMemo(
    () =>
      buildChatTimeline(
        messages,
        compactions,
        active,
        cloudEnvEntries,
        turns,
        workspaceStart,
        queuedItems,
        pendingFallbacks
      ),
    [
      messages,
      compactions,
      active,
      cloudEnvEntries,
      turns,
      workspaceStart,
      queuedItems,
      pendingFallbacks,
    ]
  );
  // The chat's bot asks, followed only when its transcript has an asking call or an answers
  // message, whatever the setting: an answers line's chips, and each asking turn's "Asked" chips.
  const touchesBots = useMemo(
    () =>
      timeline.some((item) => item.type === "botAnswers") ||
      messages.some((message) =>
        message.parts?.some(
          (part) => !("raw" in part) && part.type === "tool" && toolCardName(part) === ASKING_TOOL
        )
      ),
    [timeline, messages]
  );
  // A failed read draws every answers message as an ordinary one: none carried.
  const read = useChatBots(sessionId, touchesBots);
  const asks = read === null ? NO_ASKS : read?.asks;
  const answers = useMemo(() => asksBy(asks, "answersTurnId"), [asks]);
  const asked = useMemo(() => asksBy(asks, "askerTurnId"), [asks]);
  const firstSeq = messages[0]?.seq;

  // Commit after render (useEffect runs once per commit, not twice in StrictMode).
  useEffect(() => {
    const tracker = entranceRef.current;
    const added = commitEntrance(tracker, loading, timeline.length, firstSeq);
    if (added.length === 0) return;
    setTimeout(
      () => {
        for (const index of added) tracker.animatedIndices.delete(index);
      },
      (tempo.moderate.duration + tempo.step) * 1000
    );
  }, [loading, timeline.length, firstSeq]);

  // ── Virtualizer ──────────────────────────────────────────────────────────
  // Only renders visible turns + overscan buffer. TanStack Virtual v3 uses
  // an internal ResizeObserver on each measureElement ref to auto-detect
  // height changes from expand/collapse — no manual remeasurement needed.
  const estimateSize = useCallback(
    (index: number) => {
      const turn = timeline[index];
      if (!turn) return 100;
      if (turn.type === "compaction") return 36;
      if (turn.type === "cloudEnv" || turn.type === "start") return 32; // collapsed one-liner
      if (turn.type === "user") return turn.agentSwitch ? 96 : 60;
      if (turn.type === "botAnswers") return 32;
      // Scale estimate with message count — collapsed turns with many hidden
      // messages show a compact header + summary, while expanded turns (latest)
      // need more space. Prevents positioning glitches during scroll.
      const msgCount = turn.messages.length;
      if (msgCount <= 1) return 120;
      if (msgCount <= 3) return 200;
      return 200 + (msgCount - 3) * 40;
    },
    [timeline]
  );

  const getItemKey = useCallback(
    (index: number) => {
      const item = timeline[index];
      if (!item) return index;
      if (item.type === "compaction") return `compaction:${item.compaction.compaction_id}`;
      if (item.type === "cloudEnv") return `cloudEnv:${item.entries[0]?.id ?? index}`;
      if (item.type === "start") return "start";
      if (item.type === "user" || item.type === "botAnswers") return item.message.id;
      return item.turnId
        ? `reply:${item.afterUserId ?? echoMessageId(item.turnId)}`
        : item.messages[0].id;
    },
    [timeline]
  );

  const liveTailIndex =
    active && openTurnId
      ? timeline.findLastIndex(
          (row) => row.type === "assistant" && row.turnId === openTurnId && !row.ended
        )
      : -1;
  const {
    showScrollButton,
    isChasing,
    stopChase,
    handleScrollToBottomClick,
    transcriptRef,
    liveTailRef,
    preserveScrollPosition,
  } = useAutoScroll({
    running: active && !!openTurnId,
    // New messages can extend an existing turn; empty outcomes can add an
    // item without a message. Track both, independently of stable React keys.
    contentCount: messages.length + timeline.length,
    lastContentId: `${messages.at(-1)?.id ?? ""}:${timeline.length ? getItemKey(timeline.length - 1) : ""}`,
    messagesContainerRef,
    userSendCount,
  });

  const [previousTurn, setPreviousTurn] = useState(openTurnId);
  const [deferredTurns, setDeferredTurns] = useState<ReadonlySet<string>>(() => new Set());
  if (previousTurn !== openTurnId) {
    setPreviousTurn(openTurnId);
    if (showScrollButton && previousTurn)
      setDeferredTurns(new Set(deferredTurns).add(previousTurn));
  }
  if (!showScrollButton && deferredTurns.size) setDeferredTurns(new Set());

  const { list, listHeight, items, measure, loadOlder } = useTranscriptVirtualizer({
    paneRef: messagesContainerRef,
    count: timeline.length,
    firstSeq: messages[0]?.seq,
    estimateSize,
    getItemKey,
    isChasing,
    preserveScrollPosition,
    onLoadOlder,
  });

  const progressSlot = (
    <TurnFooterSlot>
      {working && (
        <WorkingIndicator
          activity={activity}
          startedAt={activeStartedAt}
          harness={isCloud ? null : agentHarness}
        />
      )}
    </TurnFooterSlot>
  );
  const showSessionError = !!errorMessage && (sessionStatus === "error" || active);
  const latestTurn = newestTurn(turns);
  const errorCard = showSessionError && (
    <div className="w-fit max-w-[min(100%,36rem)]" role="alert" aria-live="assertive">
      <SessionErrorCard
        sessionId={sessionId}
        message={errorMessage}
        category={errorCategory}
        agentHarness={agentHarness}
        cloud={isCloud}
        onNewChat={openNewChat}
        ranOn={{
          workspaceId: session?.bot_id ? undefined : session?.workspace_id,
          turnId: latestTurn?.turnId,
          model: latestTurn?.execution?.model,
          subscriptionId: session?.subscription_id,
        }}
        retry={
          !isCloud && session
            ? {
                here: canRetry(session, latestTurn),
                newChatIn: canRetryInNewChat(session, latestTurn)
                  ? session.workspace_id
                  : undefined,
              }
            : undefined
        }
      />
    </div>
  );
  // The failed turn shows the card itself, above its footer. An error with no such turn follows the transcript.
  const lastRow = timeline.at(-1);
  const failedRow =
    errorCard &&
    sessionStatus === "error" &&
    lastRow?.type === "assistant" &&
    lastRow.footerGroups &&
    lastRow.record?.stopReason === "error"
      ? lastRow
      : undefined;

  return (
    <div className={cn("relative min-h-0 flex-1", className)}>
      {/* Scroll container — absolute inset-0 fills the positioning wrapper */}
      <div
        id="chat-messages"
        role="log"
        aria-live="polite"
        className="scroll-fade absolute inset-0 overflow-x-hidden overflow-y-auto px-3 pt-4 [--scroll-fade-start-size:0px] md:px-6 md:pt-6"
        ref={messagesContainerRef}
      >
        {loading ? (
          <div className="space-y-4">
            <Skeleton className="h-12 w-12 rounded-full" />
            <Skeleton className="h-6 w-full" />
            <Skeleton className="h-4 w-[90%]" />
            <Skeleton className="h-4 w-[80%]" />
          </div>
        ) : timeline.length === 0 && !showSessionError && !working ? (
          bot ? (
            <BotIntro bot={bot} />
          ) : (
            <WorkspaceEmptyState
              repoName={workspaceRepoName}
              parentBranch={workspaceParentBranch}
              isFirstSession={isFirstSession}
              kind={workspaceKind}
            />
          )
        ) : (
          <>
            <div ref={transcriptRef} className="flex min-h-0 min-w-0 flex-col pb-32">
              {/* Load-older button — shown at the top when there are older messages */}
              {hasOlder && (
                <div className="flex h-10 items-center justify-center">
                  <button
                    type="button"
                    className="control-interaction text-muted-foreground hover:text-foreground bg-muted/50 hover:bg-muted flex items-center gap-2 rounded-full px-3 py-1.5 text-sm"
                    onClick={loadOlder}
                    disabled={loadingOlder}
                  >
                    {loadingOlder ? (
                      <>
                        <div className="border-foreground/20 border-t-foreground/60 h-3.5 w-3.5 animate-spin rounded-full border-2" />
                        <span>Loading earlier messages</span>
                      </>
                    ) : (
                      <span>Load earlier messages</span>
                    )}
                  </button>
                </div>
              )}
              {/* Virtual container — only visible turns + overscan are in the DOM.
                  Position: relative creates the containing block for absolute children.
                  Height = getTotalSize() so the scroll container's scrollHeight is correct. */}
              <div
                ref={list}
                style={{
                  height: listHeight,
                  width: "100%",
                  position: "relative",
                  overflowAnchor: "none", // TanStack already corrects the scroll position.
                }}
              >
                {/* eslint-disable-next-line react-hooks/refs -- StrictMode-safe entrance counter read (see comment above). */}
                {items.map((virtualItem) => {
                  const turnIndex = virtualItem.index;
                  const turn = timeline[turnIndex];
                  if (!turn) return null;

                  const spacingClass = turnSpacings[turnIndex];

                  // Animate new turns only. The counter comparison catches the first
                  // render; the Set keeps the class applied so the
                  // CSS animation isn't interrupted by streaming re-renders.
                  // Safe during streaming because animations fire per-TURN (not per-
                  // message) — streaming adds messages to the existing turn without
                  // changing turns.length, so no spurious re-animations.
                  const shouldAnimate = shouldAnimateTurn(entranceRef.current, turnIndex, firstSeq);

                  // Markers (compaction, env story) are not messages — no id.
                  const messageId = match(turn)
                    .with({ type: "user" }, (t) => t.message.id)
                    .with({ type: "assistant" }, (t) => t.messages[0]?.id)
                    .with({ type: "compaction" }, () => undefined)
                    .with({ type: "cloudEnv" }, () => undefined)
                    .with({ type: "start" }, () => undefined)
                    .with({ type: "botAnswers" }, (t) => t.message.id)
                    .exhaustive();

                  return (
                    <div
                      key={virtualItem.key}
                      ref={measure}
                      data-index={virtualItem.index}
                      data-message-id={messageId}
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: "100%",
                        transform: `translateY(${virtualItem.start}px)`,
                      }}
                    >
                      <div
                        ref={turnIndex === liveTailIndex ? liveTailRef : undefined}
                        className={cn(
                          spacingClass,
                          "chat-turn-wrapper min-w-0",
                          shouldAnimate &&
                            (turn.type === "user" ? "chat-user-enter" : "chat-item-enter")
                        )}
                      >
                        {match(turn)
                          .with({ type: "user" }, (t) => {
                            const prev = timeline[turnIndex - 1];
                            const next = timeline[turnIndex + 1];
                            return (
                              <>
                                {t.agentSwitch && <AgentSwitch {...t.agentSwitch} divider />}
                                <MessageItem
                                  message={t.message}
                                  botChat={!!botId}
                                  pending={t.pending}
                                  pendingImages={t.pendingImages}
                                  previous={
                                    !t.agentSwitch &&
                                    !t.pending &&
                                    prev?.type === "user" &&
                                    !prev.pending
                                  }
                                  next={
                                    !t.pending &&
                                    next?.type === "user" &&
                                    !next.agentSwitch &&
                                    !next.pending
                                  }
                                />
                              </>
                            );
                          })
                          .with({ type: "assistant" }, (t) => (
                            <AssistantTurn
                              rowId={String(virtualItem.key)}
                              onOpenWorked={stopChase}
                              view={view}
                              messages={t.messages}
                              turn={t.record}
                              footerGroups={t.footerGroups}
                              ended={t.ended && !deferredTurns.has(t.turnId)}
                              streaming={t.isStreaming && working}
                              agentMessages={agentMessages && active && !t.ended}
                              progressSlot={t.isStreaming ? progressSlot : undefined}
                              startedAt={t.startedAt}
                              failure={(t === failedRow && errorCard) || undefined}
                              asks={asked?.get(t.turnId)}
                            />
                          ))
                          .with({ type: "botAnswers" }, ({ message }) => {
                            // Nothing until the asks are read; then, naming no asks for it, an
                            // ordinary bubble, so no text hides behind a line.
                            if (!answers) return null;
                            const carried = answers.get(message.turn_id ?? "");
                            return !carried ? (
                              <MessageItem message={message} />
                            ) : (
                              <BotAnswersRow asks={carried} />
                            );
                          })
                          .with({ type: "compaction" }, (t) => (
                            <CompactionChip compaction={t.compaction} />
                          ))
                          .with({ type: "cloudEnv" }, (t) => <CloudEnvGroup entries={t.entries} />)
                          .with({ type: "start" }, (t) =>
                            workspaceId ? (
                              <WorkspaceStartGroup
                                workspaceId={workspaceId}
                                start={t.start}
                                onSendAgentMessage={onSendAgentMessage}
                              />
                            ) : null
                          )
                          .exhaustive()}
                      </div>
                    </div>
                  );
                })}
              </div>
              {/* Context lost — the harness silently started a fresh session
                  instead of resuming. Non-blocking: the composer stays live. */}
              <AnimatePresence>
                {contextLost && (
                  <m.div
                    key="session-context-lost"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0, transition: tempo.moderate.exit }}
                    transition={tempo.moderate}
                    className="mt-1 mr-auto w-fit max-w-[60%]"
                    role="status"
                    aria-live="polite"
                  >
                    <div className="bg-warning/10 flex items-center gap-2 rounded-lg px-3 py-2">
                      <TriangleAlert
                        className="text-warning size-3.5 shrink-0"
                        aria-hidden="true"
                      />
                      <span className="text-warning text-sm font-medium">
                        Session context was lost — the agent started fresh instead of resuming.
                      </span>
                      {onDismissContextLost && (
                        <button
                          type="button"
                          onClick={onDismissContextLost}
                          className="control-interaction text-warning/50 hover:text-warning -mr-1 shrink-0 rounded-lg p-0.5"
                          aria-label="Dismiss"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </m.div>
                )}
              </AnimatePresence>

              {/* Session-level error — rendered inline in the chat flow (law of locality) */}
              {errorCard && !failedRow && (
                <m.div
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  transition={tempo.moderate}
                  className="mt-1 px-2"
                >
                  {errorCard}
                </m.div>
              )}
              {awaitingReply && working && progressSlot}
            </div>
          </>
        )}
      </div>

      <JumpToLatest
        visible={showScrollButton}
        onClick={handleScrollToBottomClick}
        controls="chat-messages"
      />
    </div>
  );
}

function WorkingIndicator({
  activity,
  startedAt,
  harness,
}: {
  harness: string | null;
  activity: ChatTimeline["activity"];
  startedAt: string | null;
}) {
  const install = useAgentInstall(harness);
  const { formattedDuration } = useWorkingDuration({
    status: install ? null : "working",
    latestMessageSentAt: startedAt,
  });
  if (install) return null;
  const duration = formattedDuration || "0.0s";
  const variant = match(activity)
    .with("thinking", () => "thinking" as const)
    .with("tool_running", () => "toolExecuting" as const)
    .with("tool_failed", () => "error" as const)
    .otherwise(() => "generating" as const);
  return (
    <m.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={tempo.fast}
      role="status"
      aria-live="polite"
      aria-label={`Working for ${duration}`}
      className="flex items-center gap-2 px-2"
    >
      <CircularPixelGrid variant={variant} size={20} resolution={12} className="shrink-0" />
      <span className="text-foreground ml-1 font-mono text-xs tracking-tight tabular-nums opacity-50">
        {duration}
      </span>
    </m.div>
  );
}
