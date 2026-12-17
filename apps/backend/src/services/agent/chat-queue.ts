// Pure per-chat queue state machine. Owns row ordering, hold precedence,
// live steer phases, retry turnId preservation, and limit-resume checks with
// zero I/O, timers, or database dependencies.

import {
  agentOrigin,
  echoMessageId,
  steerMessageId,
  type Origin,
} from "@zvada/agent-server/protocol";
import type * as api from "@shared/api/sessions";
import { ConflictError, DifferentTurnMessageError } from "../../lib/errors";
import type { LocalSend } from "./turns";

export type QueuedMessage = LocalSend & { turnId: string };
export type SteerReceipt =
  | "acknowledged"
  | "read"
  | "queued"
  | "refused"
  | "unconfirmed"
  | "question"
  | "plan";
export type Placement = "front" | "in_place";
export type ConsumedHook = () => void;

export interface QueueOptions {
  /** Restore an interrupted send under the person's Resume control. */
  restored?: boolean;
  /** Record the actual row id, including a duplicate's. Clear the record on echo or dismissal. */
  track?: (id: string) => () => void;
}

export interface RowSummary {
  text: string;
  images: number;
}

export type LimitHold = {
  reason: "limit";
  turnId: string;
  limit: NonNullable<api.QueuedMessages["limit"]>;
};

export type QueueHold = { reason: "stopped"; by?: Origin } | { reason: "failed" } | LimitHold;

export type LiveSteer = {
  state: "steering";
  id: string;
  turnId: string;
  unread: Placement;
  answer: ReturnType<typeof Promise.withResolvers<SteerReceipt>>;
};

export type RowPhase = { state: "waiting" } | { state: "sending"; turnId: string } | LiveSteer;

export interface QueueRow {
  consumed?: ConsumedHook[];
  readonly message: QueuedMessage;
  readonly origin?: Origin;
  readonly text: string;
  readonly images: number;
  phase: RowPhase;
  held: boolean;
  reason?: string;
  ownTurn: boolean;
  /** Last turn id started for this row; persists across retries to decide id reuse vs fresh id. */
  sentAs?: { turnId: string; reuse: boolean };
  /** Last steer identity bound to this row; persists across transitions for idempotency & late echoes. */
  steerRef?: { id: string; turnId: string };
}

export type ResumeCheck =
  | { action: "open" }
  | { action: "person_only" }
  | { action: "before_reset" }
  | { action: "continue_limit"; turnId: string }
  | { action: "drain"; retryBusy: boolean };

export const MAX_QUEUED_MESSAGES = 20;
export const MAX_AGENT_MESSAGES = 5;

export class QueueLimitError extends ConflictError {
  constructor(readonly limit: "agents" | "total") {
    super(
      limit === "agents"
        ? `This chat already has ${MAX_AGENT_MESSAGES} messages from agents waiting. Wait for the chat to take one.`
        : `This chat already has ${MAX_QUEUED_MESSAGES} messages waiting. Remove one, or wait for the agent to take them.`
    );
    this.name = "QueueLimitError";
  }
}

function originKey(origin?: Origin | null): string | null {
  return origin && origin.kind !== "person" ? JSON.stringify(origin) : null;
}

function sameSender(a: Origin | undefined, b: Origin): boolean {
  if (a?.kind === "session") return b.kind === "session" && a.sessionId === b.sessionId;
  if (a?.kind === "assistant") return b.kind === "assistant" && a.id === b.id;
  return b.kind === "person";
}

/**
 * Per-chat queue invariants:
 * - Stop marks every row present, as does an interruption or the holder's failed or cancelled end.
 * - Only the end of the turn holding the chat can hold the queue, unless another end returns a row still waiting for its echo.
 * - After a Stop or interruption, the turn takes no more steers and only its usage limit marks rows again.
 * - A cancellation credits its first Stop, and one without a stopper leaves held rows for the person.
 * - All marked rows share one hold, with the person's Stop taking priority and the first agent Stop replacing a failure or limit.
 * - Only a limit can hold an empty queue, and a turn that was stopped or interrupted waits for the person's Continue at a usage limit.
 * - A person's send follows the last unheld row or leads the waiting rows if all are held, while an agent or assistant joins a standing hold.
 * - A fresh steer may enter another turn, and an agent's fallback row joins the hold.
 * - A held row may move but cannot steer into a turn or block an unheld row.
 * - With no reset time only a person may retry the limit, with the waiting head or "Continue."
 * - Resume and clearing a limit both release every marked row, and agents may resume failures, agent Stops and limits after a reported reset.
 */
export class ChatQueue {
  private items: QueueRow[] = [];
  private hold?: QueueHold;
  private answered?: string;
  /** Competing engine turn id, or `true` when the engine reported busy without naming one. */
  private busyOn?: string | true;

  constructor(readonly sessionId: string) {}

  get length(): number {
    return this.items.length;
  }

  get currentHold(): QueueHold | undefined {
    return this.hold;
  }

  get isBusy(): boolean {
    return this.busyOn !== undefined;
  }

  hasUnheldWaiting(): boolean {
    return this.items.some((item) => !item.held && item.phase.state === "waiting");
  }

  hasTurn(turnId: string): boolean {
    return this.items.some((item) => item.message.turnId === turnId);
  }

  row(id: string): QueueRow | undefined {
    return this.items.find((item) => item.message.turnId === id);
  }

  waitingRow(id: string): QueueRow | undefined {
    return this.items.find((item) => item.message.turnId === id && item.phase.state === "waiting");
  }

  isAnswered(turnId: string): boolean {
    return this.answered === turnId;
  }

  limitHoldFor(turnId: string): LimitHold["limit"] | undefined {
    return this.hold?.reason === "limit" && this.hold.turnId === turnId
      ? this.hold.limit
      : undefined;
  }

  heldRowsSnapshot(): Set<QueueRow> {
    return new Set(this.items.filter((row) => row.held));
  }

  continueDueAt(graceMs: number): number {
    return this.hold?.reason === "limit" && this.hold.limit.continues
      ? (this.hold.limit.resetsAt ?? Infinity) + graceMs
      : Infinity;
  }

  matchesBusy(turnId: string): boolean {
    return this.busyOn === turnId || this.busyOn === true;
  }

  markBusy(competingTurnId?: string): void {
    this.busyOn = competingTurnId ?? true;
  }

  clearBusy(): boolean {
    if (!this.busyOn) return false;
    this.busyOn = undefined;
    return true;
  }

  clearBusyFor(turnId: string): boolean {
    if (!this.matchesBusy(turnId)) return false;
    this.busyOn = undefined;
    return true;
  }

  /** Clear non-limit holds when no held rows remain; returns false when the queue can be pruned. */
  reconcile(activeTurnId?: string): boolean {
    if (this.hold?.reason !== "limit" && !this.items.some((row) => row.held)) {
      this.hold = undefined;
      if (!this.items.length && (!this.answered || this.answered !== activeTurnId)) {
        return false;
      }
    }
    return true;
  }

  snapshot(): api.QueuedMessages {
    const { hold } = this;
    const fenced = Boolean(this.busyOn) && this.items.some((row) => row.phase.state === "waiting");
    return {
      paused: hold?.reason ?? (fenced ? "failed" : null),
      ...(hold?.reason === "stopped" && hold.by && { stoppedBy: hold.by }),
      ...(hold?.reason === "limit" && { limit: hold.limit }),
      items: this.items.map(({ message, text, images, phase, origin, reason, ownTurn, held }) => {
        const messageId =
          phase.state === "steering"
            ? steerMessageId(phase.id)
            : phase.state === "sending"
              ? echoMessageId(phase.turnId)
              : undefined;
        return {
          id: message.turnId,
          text,
          images,
          state: phase.state,
          ...(messageId && { messageId }),
          ...(reason && { reason }),
          ...(origin && { origin }),
          ...(ownTurn && { ownTurn: true }),
          ...(held && { held: true }),
        };
      }),
    };
  }

  private markRows(turnId?: string): void {
    if (turnId !== undefined) this.answered = turnId;
    for (const row of this.items) row.held = true;
  }

  private recordStop(by?: Origin): void {
    const prior = this.hold;
    if (prior?.reason !== "stopped" || by?.kind === "person" || (!by && agentOrigin(prior.by))) {
      this.hold = { reason: "stopped", by };
    }
  }

  stop(turnId?: string, by?: Origin): void {
    this.markRows(turnId);
    this.recordStop(by);
  }

  interrupt(turnId: string | undefined, cause: "cancelled" | "failure", by?: Origin): void {
    if (!turnId || this.answered !== turnId) {
      this.markRows(turnId);
      if (cause === "failure") this.hold ??= { reason: "failed" };
    }
    if (cause === "cancelled") this.recordStop(by);
  }

  setLimitHold(turnId: string, limit: { resetsAt?: number }, autoContinue: boolean): void {
    const continues = this.answered !== turnId && limit.resetsAt !== undefined && autoContinue;
    this.markRows(turnId);
    this.hold ??= { reason: "limit", turnId, limit: { ...limit, continues } };
  }

  setLimitContinues(on: boolean): boolean {
    if (this.hold?.reason !== "limit" || this.hold.limit.resetsAt === undefined) return false;
    this.hold.limit.continues = on;
    return true;
  }

  restoreLimitHold(hold: LimitHold, heldRows: ReadonlySet<QueueRow>): void {
    for (const row of heldRows) {
      if (this.items.includes(row)) row.held = true;
    }
    this.hold = { ...hold, limit: { ...hold.limit, continues: false } };
  }

  clearHold(): void {
    this.hold = undefined;
    for (const row of this.items) row.held = false;
  }

  findDuplicate(
    turnId: string,
    content: string,
    origin?: Origin
  ): { row: QueueRow; position: number } | undefined {
    const index = this.items.findIndex((row) => row.message.turnId === turnId);
    const row = this.items[index];
    if (!row) return;
    if (row.message.content !== content || originKey(row.origin) !== originKey(origin)) {
      throw new DifferentTurnMessageError();
    }
    return { row, position: index + 1 };
  }

  createRow(
    message: QueuedMessage,
    summary: RowSummary,
    origin: Origin | undefined,
    ownTurn: boolean
  ): QueueRow {
    const sender = agentOrigin(origin);
    if (sender && this.items.filter((item) => item.origin).length >= MAX_AGENT_MESSAGES) {
      throw new QueueLimitError("agents");
    }
    if (this.items.length >= MAX_QUEUED_MESSAGES) throw new QueueLimitError("total");
    return {
      message,
      ownTurn,
      phase: { state: "waiting" },
      origin: sender,
      held: !!sender && !!this.hold,
      text: summary.text,
      images: summary.images,
    };
  }

  appendRow(item: QueueRow): number {
    if (item.held) return this.items.push(item);
    let at = 0;
    for (const [index, row] of this.items.entries()) {
      if (!row.held || row.phase.state === "sending") at = index + 1;
    }
    this.items.splice(at, 0, item);
    return at + 1;
  }

  enqueue(
    message: QueuedMessage,
    summary: RowSummary,
    origin?: Origin,
    options?: QueueOptions
  ): { position: number; inserted: boolean } {
    const sender = agentOrigin(origin);
    // Once the matching row has run, retrying a lost answer can queue it again.
    // A preserveTurnId row tracks its own durable id (e.g. bot_asks) and must not collapse onto another.
    const duplicate =
      sender &&
      !message.preserveTurnId &&
      this.items.find(
        (item) =>
          item.phase.state === "waiting" &&
          !item.message.preserveTurnId &&
          item.ownTurn === Boolean(message.ownTurn) &&
          sameSender(item.origin, sender) &&
          item.message.content === message.content
      );
    const row =
      duplicate ||
      this.createRow(message, summary, origin, !!(message.preserveTurnId || message.ownTurn));
    if (options?.track) {
      const next = options.track(row.message.turnId);
      row.consumed = row.consumed ? [...row.consumed, next] : [next];
    }
    if (duplicate) return { position: this.items.indexOf(duplicate) + 1, inserted: false };
    if (options?.restored) {
      this.recordStop();
      row.held = true;
      row.reason = "Deus restarted before this update was delivered.";
    }
    return { position: this.appendRow(row), inserted: true };
  }

  /**
   * Keep the sending head and earlier fresh steers ahead of a front-of-queue fallback.
   * Held rows stay behind unheld waiting rows so a fallback never jumps ahead of an unheld send.
   */
  putFirst(rows: QueueRow[]): void {
    const rest = this.items.filter((row) => !rows.includes(row));
    const unheld = rows.filter((row) => !row.held);
    const held = rows.filter((row) => row.held);
    if (unheld.length) {
      const at = rest.findIndex(
        (row) => row.phase.state !== "sending" && !(row.ownTurn && row.phase.state === "steering")
      );
      rest.splice(at < 0 ? rest.length : at, 0, ...unheld);
    }
    if (held.length) {
      let at = 0;
      for (const [index, row] of rest.entries()) {
        if (
          !row.held ||
          row.phase.state === "sending" ||
          (row.ownTurn && row.phase.state === "steering")
        ) {
          at = index + 1;
        }
      }
      rest.splice(at, 0, ...held);
    }
    this.items = rest;
  }

  reappend(item: QueueRow): boolean {
    const index = this.items.indexOf(item);
    if (index < 0) return false;
    this.items.splice(index, 1);
    this.appendRow(item);
    return true;
  }

  insertFreshSteer(item: QueueRow, turnId: string | undefined, waitingOnCard: boolean): void {
    if (turnId !== undefined) item.steerRef = { id: item.message.turnId, turnId };
    if (waitingOnCard) this.appendRow(item);
    else this.putFirst([item]);
  }

  move(id: string, before: string | null): boolean {
    const item = this.waitingRow(id);
    const next = before === null ? undefined : this.waitingRow(before);
    if (!item || (before !== null && !next)) return false;
    const from = this.items.indexOf(item);
    if (item === next || this.items[from + 1] === next) return false;
    this.items.splice(from, 1);
    this.items.splice(next ? this.items.indexOf(next) : this.items.length, 0, item);
    return true;
  }

  remove(row: QueueRow): { removed: boolean; consumed: ConsumedHook[] } {
    const index = this.items.indexOf(row);
    if (index < 0) return { removed: false, consumed: [] };
    this.items.splice(index, 1);
    const consumed = row.consumed ?? [];
    row.consumed = undefined;
    return { removed: true, consumed };
  }

  removeWaiting(id: string): { removed: boolean; consumed: ConsumedHook[] } {
    const item = this.waitingRow(id);
    return item ? this.remove(item) : { removed: false, consumed: [] };
  }

  removeBySentTurn(turnId: string): { removed: boolean; consumed: ConsumedHook[] } {
    const item = this.items.find((row) => row.sentAs?.turnId === turnId);
    return item ? this.remove(item) : { removed: false, consumed: [] };
  }

  nextReady(): QueueRow | undefined {
    const head = this.items.find((item) => !item.held);
    if (head?.phase.state !== "waiting") return;
    if (this.busyOn && (!this.hold || head.sentAs)) return;
    return head;
  }

  beginSend(
    head: QueueRow,
    freshTurnId: () => string
  ): { turnId: string; requestedTurnId?: string } {
    if (head !== this.items[0]) {
      this.items = [head, ...this.items.filter((row) => row !== head)];
    }
    const previous = head.sentAs;
    let turnId = head.message.turnId;
    if (previous) turnId = previous.reuse ? previous.turnId : freshTurnId();
    // A strict send can report an interruption before it returns its admission promise.
    head.sentAs = { turnId, reuse: false };
    head.phase = { state: "sending", turnId };
    delete head.reason;
    const requestedTurnId = turnId !== head.message.turnId ? head.message.turnId : undefined;
    return { turnId, requestedTurnId };
  }

  returnHead(
    turnId: string,
    reuse = false,
    reason?: string
  ): { returned: boolean; reasonUpdated: boolean; consumed: ConsumedHook[] } {
    const head = this.items.find((item) => item.sentAs?.turnId === turnId);
    if (!head?.sentAs) return { returned: false, reasonUpdated: false, consumed: [] };
    let reasonUpdated = false;
    if (reason) {
      head.reason = reason;
      if (head.phase.state === "waiting") reasonUpdated = true; // Setup already returned this attempt.
    }
    // A busy reply keeps its retry id even if Stop already returned the head.
    if (head.phase.state === "sending") head.phase = { state: "waiting" };
    else if (!reuse) return { returned: false, reasonUpdated, consumed: [] };
    // The sender retries a missing exact receipt. The queue must never run it under a new id.
    const consumed = !reuse && head.message.preserveTurnId ? this.remove(head).consumed : [];
    head.sentAs.reuse = reuse;
    return { returned: true, reasonUpdated, consumed };
  }

  beginSteer(item: QueueRow, turnId: string, unread: Placement, steerId: string): LiveSteer {
    const answer = Promise.withResolvers<SteerReceipt>();
    const live: LiveSteer = { state: "steering", id: steerId, turnId, unread, answer };
    item.steerRef = { id: steerId, turnId };
    item.phase = live;
    return live;
  }

  refuseSteer(item: QueueRow, live: LiveSteer): boolean {
    if (item.phase !== live) return false;
    item.phase = { state: "waiting" };
    return true;
  }

  rollbackSteer(
    item: QueueRow,
    live: LiveSteer
  ): { rolledBack: boolean; consumed: ConsumedHook[] } {
    if (item.phase !== live) return { rolledBack: false, consumed: [] };
    delete item.steerRef;
    item.phase = { state: "waiting" };
    const consumed = item.ownTurn ? this.remove(item).consumed : [];
    return { rolledBack: true, consumed };
  }

  recoverSteers(turnId: string, missingHead = false): { kept: string[]; consumed: ConsumedHook[] } {
    const kept: string[] = [];
    const front: QueueRow[] = [];
    for (const item of this.items) {
      if (item.phase.state !== "steering" || item.phase.turnId !== turnId) continue;
      const { id, unread, answer } = item.phase;
      item.phase = { state: "waiting" };
      item.ownTurn = true;
      answer.resolve("queued");
      if (unread === "front") front.push(item);
      kept.push(id);
    }
    if (front.length) this.putFirst(front);
    const consumed = missingHead ? this.returnHead(turnId).consumed : [];
    return { kept, consumed };
  }

  consumeEcho(
    turnId: string,
    steerId?: string
  ): { matched: boolean; withdrawTurnId?: string; consumed: ConsumedHook[] } {
    const item = this.items.find(({ sentAs, steerRef }) =>
      steerId === undefined
        ? sentAs?.turnId === turnId
        : steerRef?.id === steerId && steerRef.turnId === turnId
    );
    if (!item) return { matched: false, consumed: [] };
    const priorPhase = item.phase;
    const { consumed } = this.remove(item);
    let withdrawTurnId: string | undefined;
    if (steerId !== undefined) {
      // Clear phase before resolving so a late-rejecting steerTurn can never match item.phase === live.
      item.phase = { state: "waiting" };
      delete item.steerRef;
      if (priorPhase.state === "steering") priorPhase.answer.resolve("read");
      else if (priorPhase.state === "sending") withdrawTurnId = priorPhase.turnId;
    }
    return { matched: true, withdrawTurnId, consumed };
  }

  checkResume(by: Origin | undefined, now: number): ResumeCheck {
    const { hold } = this;
    const agent = agentOrigin(by);
    const retryBusy = this.busyOn !== undefined;
    if (!hold && !retryBusy) return { action: "open" };
    if (agent && hold?.reason === "stopped" && !agentOrigin(hold.by)) {
      return { action: "person_only" };
    }
    if (agent && hold?.reason === "limit") {
      if (hold.limit.resetsAt === undefined) return { action: "person_only" };
      if (hold.limit.resetsAt > now) return { action: "before_reset" };
    }
    if (hold?.reason === "limit" && hold.limit.resetsAt === undefined && !this.items.length) {
      return { action: "continue_limit", turnId: hold.turnId };
    }
    return { action: "drain", retryBusy };
  }

  /** Drop rows for an archived, hidden, or deleted chat and return their durable tracker hooks. */
  discard(): ConsumedHook[] {
    const hooks: ConsumedHook[] = [];
    for (const row of this.items) {
      if (row.consumed?.length) {
        hooks.push(...row.consumed);
        row.consumed = undefined;
      }
    }
    this.items = [];
    this.hold = undefined;
    this.busyOn = undefined;
    return hooks;
  }

  /** Tear down in-memory queue state on engine shutdown without clearing durable trackers. */
  reset(): void {
    for (const row of this.items) {
      if (row.phase.state === "steering") {
        const { answer } = row.phase;
        row.phase = { state: "waiting" };
        answer.resolve("queued");
      }
    }
    this.items = [];
    this.hold = undefined;
    this.busyOn = undefined;
  }
}
