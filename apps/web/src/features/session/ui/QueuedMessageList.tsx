import { useRef, useState, type ReactNode } from "react";
import { DndContext, closestCenter, type DragEndEvent } from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { AnimatePresence, useIsPresent } from "framer-motion";
import {
  ArrowUp,
  ArrowUpToLine,
  FileText,
  GripVertical,
  Image,
  Loader2,
  Pencil,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { match } from "ts-pattern";
import { api } from "@shared/api";
import { queuedWords } from "@shared/bot-messages";
import { summarizeQueuedPastedText } from "@shared/pasted-text";
import type { QueuedMessages, SteerQueuedOutcome } from "@shared/api/sessions";
import { getErrorMessage } from "@shared/lib/errors";
import { Button } from "@/components/ui/button";
import { Collapse } from "@/components/ui/collapse";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { call } from "@/platform/ws";
import { useReorderSensors } from "@/shared/hooks/useReorderSensors";
import { tempo } from "@/shared/lib/tempo";
import { cn } from "@/shared/lib/utils";
import { useQueuedMessages, useSession } from "../api/session.queries";
import { useLimitReset } from "../lib/queuedMessages";
import { limitTime } from "@/shared/lib/formatters";
import { QueueTray } from "./ComposerTray";
import { SentFrom } from "./SentFrom";

type Row = QueuedMessages["items"][number];
type Move = { id: string; before: string | null };
// dnd-kit and the Web Animations API take this tier in milliseconds.
const duration = tempo.moderate.duration * 1000;

function showError(error: unknown) {
  toast.error(getErrorMessage(error));
}

function showSteerOutcome(outcome: SteerQueuedOutcome) {
  match(outcome)
    .with("steered", "sent", "gone", () => {})
    .with("question", () => toast.info("Answer the open question first"))
    .with("plan", () => toast.info("Respond to the open plan first"))
    .with("refused", "queued", () =>
      toast.info("Couldn't steer the current turn — moved to front to send next")
    )
    .with("unconfirmed", () => toast.info("Sent — waiting for confirmation"))
    .with("own_turn", () => toast.info("Runs next in its own turn"))
    .exhaustive();
}

function ImageCount({ count, besideText }: { count: number; besideText: boolean }) {
  const label = `${count} ${count === 1 ? "image" : "images"}`;
  if (!besideText) return <span className="shrink-0">{label}</span>;
  return (
    <span
      role="img"
      aria-label={label}
      className="text-text-muted inline-flex shrink-0 items-center gap-0.5 text-xs"
    >
      <Image aria-hidden="true" className="size-3" />
      {count}
    </span>
  );
}

function PastedTextCount({
  count,
  firstTitle,
  besideText,
}: {
  count: number;
  firstTitle?: string;
  besideText: boolean;
}) {
  const label = `${count} pasted ${count === 1 ? "text" : "texts"}`;
  if (!besideText) {
    return (
      <span className="inline-flex min-w-0 items-center gap-1 truncate" title={firstTitle ?? label}>
        <FileText aria-hidden="true" className="text-text-muted size-3 shrink-0" />
        <span className="truncate">{count === 1 && firstTitle ? firstTitle : label}</span>
      </span>
    );
  }
  return (
    <span
      role="img"
      aria-label={label}
      title={firstTitle ?? label}
      className="text-text-muted inline-flex shrink-0 items-center gap-0.5 text-xs"
    >
      <FileText aria-hidden="true" className="size-3" />
      {count}
    </span>
  );
}

interface QueueControls {
  sessionId: string;
  turnId?: string;
  canSteer: boolean;
  editDisabled: boolean;
  onEdit: (id: string) => Promise<void>;
}

function QueuedRow({
  row: { id, text, images, origin, reason, ownTurn, held },
  isFirst,
  isFirstUnheld,
  hasUnheld,
  moving,
  onMoveToFront,
  sessionId,
  turnId,
  canSteer,
  editDisabled,
  onEdit,
  inBot,
}: QueueControls & {
  row: Row;
  /** This chat is a bot's: a row another chat's agent sent here may be Deus's ask. */
  inBot: boolean;
  isFirst: boolean;
  isFirstUnheld: boolean;
  hasUnheld: boolean;
  moving: boolean;
  onMoveToFront: (id: string) => Promise<void> | undefined;
}) {
  // Deus's own text between a chat and a bot: shown in the person's words, and not theirs to edit.
  // The sending chat as its "Sent from" chip reads it (one cached read).
  const from = useSession(origin?.kind === "session" ? origin.sessionId : null).data;
  const deus =
    origin?.kind === "session" ? queuedWords(text, { fromBot: !!from?.bot_id, inBot }) : undefined;
  // In a bot's chat, Deus's words are another chat's ask: Remove stops it, so it reads as stopped.
  const ask = inBot && deus !== undefined;
  const rawWords = deus ?? text;
  const pasteSummary = summarizeQueuedPastedText(rawWords);
  const words = pasteSummary.text;
  const present = useIsPresent();
  const sortable = present;
  const [steering, setSteering] = useState(false);
  const steeringRef = useRef(false);
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
    index,
  } = useSortable({
    id,
    disabled: { draggable: !sortable || moving, droppable: !sortable },
    transition: { duration, easing: "var(--ease-move)" },
  });

  function handleSteer(e: { detail?: number }) {
    if ((e.detail ?? 1) > 1 || steeringRef.current) return;
    steeringRef.current = true;
    setSteering(true);
    return call(api.steerQueuedMessage, { sessionId, id, turnId })
      .then(({ outcome }) => showSteerOutcome(outcome))
      .catch(showError)
      .finally(() => {
        steeringRef.current = false;
        setSteering(false);
      });
  }

  function handleMoveToFront(e: { detail?: number }) {
    if ((e.detail ?? 1) > 1 || moving) return;
    return onMoveToFront(id);
  }

  return (
    <div
      ref={setNodeRef}
      data-queued-row=""
      {...(!present && { inert: "" })}
      style={{
        transform: CSS.Translate.toString(transform ? { ...transform, x: 0 } : null),
        transition,
      }}
      className={cn(
        "relative",
        !isFirst && "border-border-subtle border-t",
        isDragging && "z-10 border-t-transparent"
      )}
    >
      <Collapse>
        <div
          className={cn(
            "text-text-secondary hover:bg-control-hover my-0.5 flex h-8 items-center gap-1 rounded-lg px-0.5 text-sm pointer-coarse:h-12",
            (origin || reason) && "h-auto min-h-12 py-1 pointer-coarse:min-h-18",
            isDragging && "bg-control-surface ring-border-strong shadow-sm ring-1"
          )}
        >
          <div className="w-7 shrink-0 pointer-coarse:w-11">
            <Button
              ref={setActivatorNodeRef}
              {...attributes}
              {...listeners}
              size="icon-xs"
              variant="ghost"
              className="text-text-tertiary cursor-grab active:cursor-grabbing"
              aria-label={`Reorder queued message ${index + 1}`}
              title="Reorder queued message"
            >
              <GripVertical className="size-4" />
            </Button>
          </div>
          <div
            className={cn(
              "flex min-w-0 flex-1 items-center gap-1.5",
              (origin || reason) && "grid grid-cols-[minmax(0,1fr)_auto] gap-y-0"
            )}
          >
            {origin && (
              <div className="col-span-full flex min-w-0">
                <SentFrom origin={origin} />
              </div>
            )}
            {words && (
              <span
                className={cn("truncate", held && hasUnheld && "text-text-tertiary")}
                title={words}
              >
                {words}
              </span>
            )}
            {held && hasUnheld && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="text-text-tertiary text-2xs shrink-0 cursor-default font-medium select-none">
                    Paused
                  </span>
                </TooltipTrigger>
                <TooltipContent>Paused from earlier — press Resume to run</TooltipContent>
              </Tooltip>
            )}
            {reason && <span className="text-warning col-span-full text-xs">{reason}</span>}
            {pasteSummary.pasteCount > 0 && (
              <PastedTextCount
                count={pasteSummary.pasteCount}
                firstTitle={pasteSummary.firstPasteTitle}
                besideText={Boolean(words)}
              />
            )}
            {images > 0 && (
              <ImageCount count={images} besideText={Boolean(words || pasteSummary.pasteCount)} />
            )}
          </div>
          <div className="flex shrink-0 items-center justify-end">
            {!deus && (
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label="Edit queued message"
                title="Edit queued message"
                disabled={editDisabled}
                onClick={() => onEdit(id).catch(showError)}
              >
                <Pencil className="size-3.5" />
              </Button>
            )}
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="Remove queued message"
              title="Remove queued message"
              onClick={() =>
                (ask
                  ? call(api.stopAsk, { botSessionId: sessionId, botTurnId: id })
                  : call(api.removeQueuedMessage, { sessionId, id })
                ).catch(showError)
              }
            >
              <X className="size-3.5" />
            </Button>
            <div className="grid w-8 place-items-center pointer-coarse:w-11">
              {!held &&
                (ownTurn ? (
                  isFirstUnheld ? (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="text-text-tertiary text-2xs cursor-default font-medium select-none">
                          Next
                        </span>
                      </TooltipTrigger>
                      <TooltipContent>Queued next — runs in its own turn</TooltipContent>
                    </Tooltip>
                  ) : (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          className="text-text-tertiary hover:text-text-primary rounded-full"
                          aria-label="Move to front"
                          disabled={moving}
                          onClick={handleMoveToFront}
                        >
                          <ArrowUpToLine className="size-3.5" />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>Move to front — runs next in its own turn</TooltipContent>
                    </Tooltip>
                  )
                ) : (
                  canSteer && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          className="group rounded-full hover:bg-transparent active:bg-transparent"
                          aria-label="Send to current turn"
                          aria-busy={steering || undefined}
                          disabled={steering}
                          onClick={handleSteer}
                        >
                          <span className="bg-control-surface ring-border-strong text-text-primary group-hover:bg-control-surface-hover group-active:bg-control-surface-pressed grid size-6 place-items-center rounded-full ring-1 transition-colors ring-inset">
                            {steering ? (
                              <Loader2 className="size-3.5 animate-spin" />
                            ) : (
                              <ArrowUp className="size-3.5" />
                            )}
                          </span>
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>Send to current turn</TooltipContent>
                    </Tooltip>
                  )
                ))}
            </div>
          </div>
        </div>
      </Collapse>
    </div>
  );
}

// Apply just this drop to the live rows while the host answers. A delivery can remove either row.
function previewMove(items: Row[], move: Move | null) {
  if (!move) return items;
  const from = items.findIndex((row) => row.state === "waiting" && row.id === move.id);
  const before =
    move.before === null
      ? items.length
      : items.findIndex((row) => row.state === "waiting" && row.id === move.before);
  if (from < 0 || before < 0) return items;
  return arrayMove(items, from, before > from ? before - 1 : before);
}

export function QueuedMessageList({
  leading,
  leadingOpen = false,
  ...controls
}: QueueControls & {
  /** Above the queue in its card (the bots a chat asked); it mounts and closes itself. */
  leading?: ReactNode;
  /** The card is open for `leading` alone. */
  leadingOpen?: boolean;
}) {
  const { sessionId } = controls;
  const { data } = useQueuedMessages(sessionId);
  const session = useSession(sessionId).data;
  const inBot = !!session?.bot_id;
  const [pending, setPending] = useState<Move | null>(null);
  const [resuming, setResuming] = useState(false);
  const movingRef = useRef(false);
  const resumingRef = useRef(false);
  const settling = useRef<Animation>();
  // In-flight steering and sending rows render directly in the chat transcript as subtle bubbles.
  const items = (data?.items ?? []).filter((row) => row.state === "waiting");
  const rows = previewMove(items, pending);
  const waiting = rows.map((row) => row.id);
  const firstUnheldWaitingId = rows.find((row) => !row.held)?.id;
  const sensors = useReorderSensors();
  const resetsAt = data?.limit?.resetsAt;
  const resetPassed = useLimitReset(resetsAt);
  const until = resetsAt !== undefined && !resetPassed ? limitTime(resetsAt) : null;
  const pause = {
    stopped: "Queue paused. The agent was stopped.",
    failed: "Queue paused after an error.",
    limit: until ? `Queue paused until ${until}.` : "Queue paused. A usage limit was reached.",
  };

  function handleResume() {
    if (resumingRef.current) return;
    resumingRef.current = true;
    setResuming(true);
    return call(api.resumeQueuedMessages, { sessionId })
      .catch(showError)
      .finally(() => {
        resumingRef.current = false;
        setResuming(false);
      });
  }

  function commitMove(move: Move): Promise<void> {
    movingRef.current = true;
    setPending(move);
    return call(api.moveQueuedMessage, { sessionId, ...move })
      .then(() => undefined, showError)
      .finally(() => {
        movingRef.current = false;
        setPending(null);
      });
  }

  function moveToFront(id: string) {
    if (movingRef.current || !firstUnheldWaitingId || firstUnheldWaitingId === id) return;
    return commitMove({ id, before: firstUnheldWaitingId });
  }

  function drop({ active, over, activatorEvent }: DragEndEvent) {
    if (!over || over.id === active.id || movingRef.current) return;
    const id = String(active.id);
    const from = waiting.indexOf(id);
    const to = waiting.indexOf(String(over.id));
    if (from < 0 || to < 0) return;
    const before = arrayMove(waiting, from, to)[to + 1] ?? null;
    const move = { id, before };
    const target = activatorEvent.target;
    const row = target instanceof Element && target.closest<HTMLElement>("[data-queued-row]");
    if (
      row &&
      activatorEvent.type !== "keydown" &&
      !matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      // The sortable commits its slot immediately. Carry the pointer's remaining offset into it.
      const top = row.getBoundingClientRect().top;
      requestAnimationFrame(() => {
        const offset = top - row.getBoundingClientRect().top;
        if (!row.isConnected || !offset) return;
        settling.current = row.firstElementChild?.animate(
          [{ translate: `0 ${offset}px` }, { translate: "0 0" }],
          {
            duration,
            easing: getComputedStyle(row).getPropertyValue("--ease-move"),
          }
        );
      });
    }
    void commitMove(move);
  }

  const position = (id: string | number) => waiting.indexOf(String(id)) + 1;
  return (
    <QueueTray
      hasRows={rows.length > 0 || leadingOpen}
      workingHarness={session?.status === "working" ? session.agent_harness : null}
    >
      {leading}
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragStart={() => settling.current?.cancel()}
        onDragEnd={drop}
        accessibility={{
          announcements: {
            onDragStart: ({ active }) =>
              `Picked up queued message ${position(active.id)} of ${waiting.length}.`,
            onDragOver: ({ over }) =>
              over ? `Position ${position(over.id)} of ${waiting.length}.` : undefined,
            onDragEnd: ({ over }) =>
              over ? `Dropped at position ${position(over.id)}.` : "Move cancelled.",
            onDragCancel: () => "Move cancelled.",
          },
        }}
      >
        <SortableContext items={waiting} strategy={verticalListSortingStrategy}>
          <div className={cn(rows.length > 0 && "pt-1.5 pb-1")}>
            <AnimatePresence initial={false}>
              {rows.length > 0 && data?.paused && (
                <Collapse key="paused" className="bg-control-surface sticky top-0 z-10 rounded-lg">
                  <div className="text-text-secondary flex min-h-8 items-center justify-between gap-2 px-2 text-xs">
                    <span role="status">{pause[data.paused]}</span>
                    <Button
                      size="xs"
                      variant="secondary"
                      disabled={resuming}
                      onClick={handleResume}
                    >
                      Resume
                    </Button>
                  </div>
                </Collapse>
              )}
              {rows.map((row, rowIndex) => (
                <QueuedRow
                  key={row.id}
                  row={row}
                  isFirst={rowIndex === 0}
                  isFirstUnheld={row.id === firstUnheldWaitingId}
                  hasUnheld={Boolean(firstUnheldWaitingId)}
                  moving={!!pending}
                  onMoveToFront={moveToFront}
                  inBot={inBot}
                  {...controls}
                />
              ))}
            </AnimatePresence>
          </div>
        </SortableContext>
      </DndContext>
    </QueueTray>
  );
}
