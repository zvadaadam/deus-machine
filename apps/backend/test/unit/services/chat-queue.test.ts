import { describe, expect, it, vi } from "vitest";
import type { Origin } from "@zvada/agent-server/protocol";
import { DifferentTurnMessageError } from "../../../src/lib/errors";
import {
  ChatQueue,
  MAX_AGENT_MESSAGES,
  MAX_QUEUED_MESSAGES,
  QueueLimitError,
  type QueuedMessage,
  type RowSummary,
} from "../../../src/services/agent/chat-queue";

const fromPerson: Origin = { kind: "person" };
const fromChat: Origin = { kind: "session", sessionId: "lead", name: "Lead" };
const fromOtherChat: Origin = { kind: "session", sessionId: "peer", name: "Peer" };

const msg = (
  turnId: string,
  content = `Message ${turnId}`,
  extra?: Partial<QueuedMessage>
): QueuedMessage => ({
  sessionId: "s1",
  turnId,
  content,
  agentHarness: "codex-app-server",
  model: "gpt-5.3-codex",
  ...extra,
});

const summary = (text: string, images = 0): RowSummary => ({ text, images });

describe("ChatQueue pure state machine", () => {
  it("places unheld person sends ahead of held rows while agents join the standing hold", () => {
    const q = new ChatQueue("s1");
    q.enqueue(msg("A1"), summary("A1"), fromChat);
    q.stop("T1", fromPerson);

    expect(q.enqueue(msg("P1"), summary("P1"), undefined)).toEqual({ position: 1, inserted: true });
    expect(q.enqueue(msg("P2"), summary("P2"), undefined)).toEqual({ position: 2, inserted: true });
    expect(q.enqueue(msg("A2"), summary("A2"), fromChat)).toEqual({ position: 4, inserted: true });

    expect(q.snapshot().items.map((r) => [r.id, Boolean(r.held)])).toEqual([
      ["P1", false],
      ["P2", false],
      ["A1", true],
      ["A2", true],
    ]);
  });

  it("coalesces identical compatible agent messages, isolates ownTurn/preserveTurnId, and returns cleanup hooks separately", () => {
    const q = new ChatQueue("s1");
    const firstConsumed = vi.fn();
    const secondConsumed = vi.fn();

    expect(
      q.enqueue(msg("r1", "Update"), summary("Update"), fromChat, { track: () => firstConsumed })
    ).toEqual({ position: 1, inserted: true });
    expect(
      q.enqueue(msg("r2", "Update"), summary("Update"), fromChat, { track: () => secondConsumed })
    ).toEqual({ position: 1, inserted: false });

    // An ownTurn request never coalesces onto a steerable waiting row with identical text.
    expect(
      q.enqueue(msg("own-1", "Update", { ownTurn: true }), summary("Update"), fromChat)
    ).toEqual({ position: 2, inserted: true });

    // PreserveTurnId rows never coalesce even with identical text & sender.
    expect(
      q.enqueue(msg("ask-1", "Update", { preserveTurnId: true }), summary("Update"), fromChat)
    ).toEqual({ position: 3, inserted: true });
    expect(
      q.enqueue(msg("ask-2", "Update", { preserveTurnId: true }), summary("Update"), fromChat)
    ).toEqual({ position: 4, inserted: true });

    expect(q.snapshot().items.map((r) => r.id)).toEqual(["r1", "own-1", "ask-1", "ask-2"]);
    const removed = q.removeWaiting("r1");
    expect(removed.removed).toBe(true);
    // Core returns each coalesced hook separately so the shell isolates exceptions per callback.
    expect(firstConsumed).not.toHaveBeenCalled();
    expect(secondConsumed).not.toHaveBeenCalled();
    expect(removed.consumed).toEqual([firstConsumed, secondConsumed]);
    for (const hook of removed.consumed) hook();
    expect(firstConsumed).toHaveBeenCalledOnce();
    expect(secondConsumed).toHaveBeenCalledOnce();
  });

  it("enforces agent and total queue caps with QueueLimitError", () => {
    const q = new ChatQueue("s1");
    for (let i = 0; i < MAX_AGENT_MESSAGES; i++) {
      q.enqueue(msg(`a-${i}`, `Agent ${i}`), summary(`Agent ${i}`), fromChat);
    }
    expect(() =>
      q.enqueue(msg("a-over", "Agent over"), summary("Agent over"), fromChat)
    ).toThrowError(QueueLimitError);

    for (let i = MAX_AGENT_MESSAGES; i < MAX_QUEUED_MESSAGES; i++) {
      q.enqueue(msg(`p-${i}`, `Person ${i}`), summary(`Person ${i}`));
    }
    expect(() => q.enqueue(msg("p-over", "Over"), summary("Over"))).toThrowError(QueueLimitError);
  });

  it("enforces hold precedence: person Stop > unattributed Stop > agent Stop > failure/limit", () => {
    const q = new ChatQueue("s1");
    q.enqueue(msg("r1"), summary("r1"));

    // Failure -> replaced by agent Stop -> replaced by unattributed Stop -> replaced by person Stop.
    q.interrupt("T1", "failure");
    expect(q.currentHold).toEqual({ reason: "failed" });

    q.stop("T1", fromChat);
    expect(q.currentHold).toEqual({ reason: "stopped", by: fromChat });

    // Second agent Stop does not overwrite the first agent Stop.
    q.stop("T1", fromOtherChat);
    expect(q.currentHold).toEqual({ reason: "stopped", by: fromChat });

    // Unattributed Stop replaces agent Stop (leaves rows for the person).
    q.interrupt("T1", "cancelled", undefined);
    expect(q.currentHold).toEqual({ reason: "stopped", by: undefined });

    // Person Stop takes highest priority; subsequent agent/unattributed stops cannot displace it.
    q.stop("T1", fromPerson);
    q.stop("T1", fromChat);
    q.interrupt("T1", "cancelled", undefined);
    q.setLimitHold("T1", { resetsAt: 10_000 }, true);
    expect(q.currentHold).toEqual({ reason: "stopped", by: fromPerson });
  });

  it("only retains an empty queue for a limit hold or an active stopped turn", () => {
    const q = new ChatQueue("s1");
    q.stop("T1", fromPerson);
    // Non-limit hold clears when no rows are held, but queue stays while T1 is active (answered === T1).
    expect(q.reconcile("T1")).toBe(true);
    expect(q.currentHold).toBeUndefined();
    expect(q.isAnswered("T1")).toBe(true);
    // Once T1 ends, empty queue prunes cleanly.
    expect(q.reconcile(undefined)).toBe(false);

    // A limit hold retains even an empty queue.
    q.setLimitHold("T2", { resetsAt: 20_000 }, true);
    expect(q.reconcile(undefined)).toBe(true);
    expect(q.currentHold).toEqual({
      reason: "limit",
      turnId: "T2",
      limit: { resetsAt: 20_000, continues: true },
    });
  });

  it("manages send promotion, turnId reuse vs fresh retry ids, and preserveTurnId removal", () => {
    const q = new ChatQueue("s1");
    q.enqueue(msg("H1"), summary("H1"), fromChat);
    q.stop("T0", fromPerson);
    q.enqueue(msg("P1"), summary("P1"));
    q.enqueue(msg("ASK", "Ask", { preserveTurnId: true }), summary("Ask"));

    const head = q.nextReady()!;
    expect(head.message.turnId).toBe("P1");
    expect(q.beginSend(head, () => "unused")).toEqual({ turnId: "P1", requestedTurnId: undefined });
    expect(q.snapshot().items[0]).toMatchObject({
      id: "P1",
      state: "sending",
      messageId: "echo-P1",
    });

    // Busy refusal keeps reuse: true so retry sends the same turnId.
    expect(q.returnHead("P1", true)).toEqual({
      returned: true,
      reasonUpdated: false,
      consumed: [],
    });
    expect(q.beginSend(q.nextReady()!, () => "unused")).toEqual({
      turnId: "P1",
      requestedTurnId: undefined,
    });

    // Failure sets reuse: false so the next retry mints a fresh turnId and records requestedTurnId.
    expect(q.returnHead("P1", false, "Boom")).toEqual({
      returned: true,
      reasonUpdated: false,
      consumed: [],
    });
    expect(q.snapshot().items[0]).toMatchObject({ id: "P1", state: "waiting", reason: "Boom" });
    expect(q.beginSend(q.nextReady()!, () => "P1-retry")).toEqual({
      turnId: "P1-retry",
      requestedTurnId: "P1",
    });
    expect(q.snapshot().items[0]?.messageId).toBe("echo-P1-retry");

    // PreserveTurnId rows are dropped on non-reuse return instead of retrying under a fresh id.
    q.consumeEcho("P1-retry");
    const askHead = q.nextReady()!;
    q.beginSend(askHead, () => "unused");
    expect(q.returnHead("ASK", false, "Failed")).toEqual({
      returned: true,
      reasonUpdated: false,
      consumed: [],
    });
    expect(q.hasTurn("ASK")).toBe(false);
  });

  it("keeps held fallback rows behind unheld waiting rows in putFirst and reappend", () => {
    const q = new ChatQueue("s1");
    q.enqueue(msg("H1"), summary("H1"), fromChat);
    q.stop("T1", fromPerson);
    q.enqueue(msg("P1"), summary("P1"));

    const agentFallback = q.createRow(msg("A-fb"), summary("A-fb"), fromChat, true);
    expect(agentFallback.held).toBe(true);
    q.insertFreshSteer(agentFallback, "T2", false);

    expect(q.snapshot().items.map((r) => [r.id, Boolean(r.held)])).toEqual([
      ["P1", false],
      ["A-fb", true],
      ["H1", true],
    ]);

    // A fresh unheld steer placed first falls back after unheld rows (ahead of held rows) via reappend.
    const personSteer = q.createRow(msg("P-steer"), summary("P-steer"), undefined, true);
    q.insertFreshSteer(personSteer, "T2", false);
    expect(q.snapshot().items.map((r) => r.id)).toEqual(["P-steer", "P1", "A-fb", "H1"]);
    expect(q.reappend(personSteer)).toBe(true);
    expect(q.snapshot().items.map((r) => r.id)).toEqual(["P1", "P-steer", "A-fb", "H1"]);
  });

  it("clears phase before resolving steer echo so a late rollbackSteer is a strict no-op", async () => {
    const q = new ChatQueue("s1");
    const item = q.createRow(msg("S1"), summary("S1"), undefined, true);
    q.insertFreshSteer(item, "T1", false);
    const live = q.beginSteer(item, "T1", "front", "S1");

    expect(q.snapshot().items[0]).toMatchObject({
      id: "S1",
      state: "steering",
      messageId: "steer-S1",
    });

    const consumed = q.consumeEcho("T1", "S1");
    expect(consumed).toEqual({ matched: true, withdrawTurnId: undefined, consumed: [] });
    await expect(live.answer.promise).resolves.toBe("read");

    // Late deterministic rejection arriving after echo must NOT match item.phase === live.
    expect(q.rollbackSteer(item, live)).toEqual({ rolledBack: false, consumed: [] });
    expect(q.length).toBe(0);
  });

  it("returns withdrawTurnId when a late steer echo arrives while the recovered row is sending", async () => {
    const q = new ChatQueue("s1");
    const item = q.createRow(msg("S1"), summary("S1"), undefined, true);
    q.insertFreshSteer(item, "T1", false);
    const live = q.beginSteer(item, "T1", "front", "S1");

    expect(q.recoverSteers("T1")).toEqual({ kept: ["S1"], consumed: [] });
    await expect(live.answer.promise).resolves.toBe("queued");
    expect(item.ownTurn).toBe(true);
    expect(item.steerRef).toEqual({ id: "S1", turnId: "T1" });

    // Recovered row starts its own retry turn, then the old turn echoes the steer late.
    const started = q.beginSend(q.nextReady()!, () => "retry-1");
    expect(started.turnId).toBe("S1");
    expect(q.consumeEcho("T1", "S1")).toEqual({
      matched: true,
      withdrawTurnId: "S1",
      consumed: [],
    });
    expect(q.length).toBe(0);
  });

  it("enforces checkResume permissions for person vs agent across stops, limits, and busy fences", () => {
    const q = new ChatQueue("s1");
    expect(q.checkResume(fromPerson, 1000)).toEqual({ action: "open" });

    q.enqueue(msg("r1"), summary("r1"));
    q.stop("T1", fromPerson);
    expect(q.checkResume(fromChat, 1000)).toEqual({ action: "person_only" });
    expect(q.checkResume(fromPerson, 1000)).toEqual({ action: "drain", retryBusy: false });

    // Agent stop can be resumed by an agent.
    q.clearHold();
    q.stop("T2", fromChat);
    expect(q.checkResume(fromChat, 1000)).toEqual({ action: "drain", retryBusy: false });

    // Limit with reported reset blocks agents before reset, allows after.
    q.clearHold();
    q.setLimitHold("T3", { resetsAt: 5000 }, false);
    expect(q.checkResume(fromChat, 4000)).toEqual({ action: "before_reset" });
    expect(q.checkResume(fromChat, 5000)).toEqual({ action: "drain", retryBusy: false });

    // Empty unscheduled limit routes person to continue_limit and blocks agents.
    q.removeWaiting("r1");
    q.clearHold();
    q.setLimitHold("T4", {}, false);
    expect(q.checkResume(fromChat, 5000)).toEqual({ action: "person_only" });
    expect(q.checkResume(fromPerson, 5000)).toEqual({ action: "continue_limit", turnId: "T4" });

    // Busy fence without hold resumes with retryBusy: true.
    q.clearHold();
    q.markBusy("competing");
    expect(q.checkResume(fromPerson, 5000)).toEqual({ action: "drain", retryBusy: true });
  });

  it("separates discard (returns durable consumed hooks) from reset (resolves live steers without consumed)", async () => {
    const discardedHook = vi.fn();
    const q1 = new ChatQueue("s1");
    q1.enqueue(msg("d1"), summary("d1"), fromChat, { track: () => discardedHook });
    const hooks = q1.discard();
    expect(q1.length).toBe(0);
    expect(discardedHook).not.toHaveBeenCalled();
    expect(hooks).toHaveLength(1);
    hooks[0]!();
    expect(discardedHook).toHaveBeenCalledOnce();

    const resetHook = vi.fn();
    const q2 = new ChatQueue("s2");
    q2.enqueue(msg("r1"), summary("r1"), fromChat, { track: () => resetHook });
    const row = q2.row("r1")!;
    const live = q2.beginSteer(row, "T1", "in_place", "st1");
    q2.reset();
    await expect(live.answer.promise).resolves.toBe("queued");
    expect(resetHook).not.toHaveBeenCalled();
    expect(q2.length).toBe(0);
  });

  it("validates duplicate turnIds against content/origin and reorders waiting rows via move", () => {
    const q = new ChatQueue("s1");
    q.enqueue(msg("m1", "One"), summary("One"));
    q.enqueue(msg("m2", "Two"), summary("Two"));
    q.enqueue(msg("m3", "Three"), summary("Three"));

    expect(() => q.findDuplicate("m1", "Different")).toThrowError(DifferentTurnMessageError);
    expect(() => q.findDuplicate("m1", "One", fromChat)).toThrowError(DifferentTurnMessageError);
    expect(q.findDuplicate("m2", "Two")?.position).toBe(2);

    expect(q.move("m3", "m1")).toBe(true);
    expect(q.snapshot().items.map((r) => r.id)).toEqual(["m3", "m1", "m2"]);
    // Adjacent/self moves are no-ops.
    expect(q.move("m3", "m1")).toBe(false);
    expect(q.move("m1", "m1")).toBe(false);
    // Moving to end via null works.
    expect(q.move("m3", null)).toBe(true);
    expect(q.snapshot().items.map((r) => r.id)).toEqual(["m1", "m2", "m3"]);
  });
});
