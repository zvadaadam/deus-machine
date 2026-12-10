import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeClient, RuntimeError, type RuntimeState } from "../src/index";
import { Socket } from "./socket";

/** Deterministic PRNG (mulberry32) so any discovered failure is 100% reproducible by seed. */
function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

interface SubRecord {
  key: string;
  resource: string;
  params: Record<string, unknown>;
  unsubscribe: () => void;
  snapshots: unknown[];
  deltas: number;
  active: boolean;
}

interface ListenerRecord {
  key: string;
  stream: string;
  filter: Record<string, unknown>;
  unlisten: () => void;
  events: unknown[];
  replays: unknown[];
  resets: number;
  subscribedCount: number;
  refused: boolean;
  active: boolean;
}

interface OpRecord {
  kind: "request" | "mutation";
  sentFrameId: string | null;
  startedWhileOnline: boolean;
  settled: boolean;
  resolvedValue?: unknown;
  errorKind?: string;
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

function runSchedule(seed: number, steps: number) {
  return (async () => {
    const rng = mulberry32(seed);
    const sockets: Array<{ socket: Socket; gen: number }> = [];
    let dialSeq = 0;
    let currentGen = 0;
    const pendingOpens: Array<{
      gen: number;
      resolve: (socket: Socket) => void;
      reject: (err: Error) => void;
    }> = [];
    let authFailureCalls = 0;
    let disposeCallbacks = 0;
    const stateHistory: RuntimeState[] = [];

    const client = new RuntimeClient(
      { host: `host-${seed}`, account: "acct-1", grant: "grant-1" },
      {
        open: () => {
          const gen = ++dialSeq;
          currentGen = gen;
          // Half the time resolve synchronously; half the time hold the open promise
          // pending so connect timeouts, forceReconnect, wake, and dispose can race with it.
          if (rng() < 0.5) {
            const socket = new Socket();
            sockets.push({ socket, gen });
            return Promise.resolve(socket);
          }
          return new Promise<Socket>((resolve, reject) => {
            pendingOpens.push({ gen, resolve, reject });
          });
        },
        authenticate: () => ({ type: "auth", token: "tok" }),
        onAuthFailure: () => {
          authFailureCalls++;
        },
        retryMs: 25,
        timeoutMs: 80,
        heartbeatIntervalMs: 100,
        heartbeatTimeoutMs: 40,
        random: () => 0.5,
      }
    );

    client.onStateChange((state) => stateHistory.push(state));
    client.onDispose(() => disposeCallbacks++);

    const subs: SubRecord[] = [];
    const listeners: ListenerRecord[] = [];
    const ops: OpRecord[] = [];
    // Track expected cursor per stream key (for numbered streams)
    const streamCursor = new Map<string, number>();
    const seenMutateIds = new Set<string>();
    const trace: string[] = [];

    const resources = ["workspaces", "sessions", "settings"] as const;
    const paramSets = [{ scope: "a" }, { scope: "b" }] as const;
    const streams = ["sessionEvents", "terminalOutput"] as const;
    const filterSets = [{ sessionId: "s1" }, { sessionId: "s2" }] as const;

    let endedState: "disposed" | "revoked" | null = null;
    let socketCountAtEnd = 0;
    let pendingOpensAtEnd = 0;

    function currentSocket(): Socket | undefined {
      const entry = sockets.find((s) => s.gen === currentGen);
      return entry && entry.socket.readyState !== 3 ? entry.socket : undefined;
    }

    /** Find the latest wire subscription id for a resource key on the current socket. */
    function latestWireSubId(
      socket: Socket,
      resource: string,
      params: Record<string, unknown>
    ): string | undefined {
      const paramJson = JSON.stringify(params);
      for (let i = socket.sent.length - 1; i >= 0; i--) {
        const frame = socket.sent[i]!;
        if (
          frame.type === "q:subscribe" &&
          frame.resource === resource &&
          JSON.stringify(frame.params ?? {}) === paramJson &&
          typeof frame.id === "string"
        ) {
          return frame.id;
        }
      }
      return undefined;
    }

    function checkInvariants(step: number) {
      const state = client.getState();
      const diag = client.diagnostics();
      const ctx = `seed=${seed} step=${step} state=${state} trace=${trace.slice(-8).join(" -> ")}`;

      expect(client.isConnected(), ctx).toBe(state === "online");
      expect(diag.state, ctx).toBe(state);

      // Once disposed/revoked, state is permanently terminal and all tables are empty.
      if (endedState !== null) {
        expect(state, ctx).toBe(endedState);
        expect(diag.subscriptions, ctx).toBe(0);
        expect(diag.observers, ctx).toBe(0);
        expect(diag.pending, ctx).toBe(0);
        expect(disposeCallbacks, ctx).toBe(1);
        expect(pendingOpens.length, ctx).toBeLessThanOrEqual(pendingOpensAtEnd);
      } else {
        if (state === "disposed" || state === "revoked") {
          endedState = state;
          socketCountAtEnd = sockets.length;
          pendingOpensAtEnd = pendingOpens.length;
          for (const s of subs) s.active = false;
          for (const l of listeners) l.active = false;
          expect(diag.subscriptions, ctx).toBe(0);
          expect(diag.observers, ctx).toBe(0);
          expect(diag.pending, ctx).toBe(0);
          expect(disposeCallbacks, ctx).toBe(1);
        } else {
          // Subscription deduplication invariant
          const activeSubs = subs.filter((s) => s.active);
          const uniqueSubKeys = new Set(activeSubs.map((s) => s.key));
          expect(diag.subscriptions, ctx).toBe(uniqueSubKeys.size);
          expect(diag.observers, ctx).toBe(activeSubs.length);

          // When offline, no pending request/mutation may remain unresolved in the pending map
          if (state === "offline") {
            expect(diag.pending, ctx).toBe(0);
          }
        }
      }

      // Mutation safety invariant: a mutation frame is NEVER transmitted twice across any sockets
      for (let sIdx = 0; sIdx < sockets.length; sIdx++) {
        const sock = sockets[sIdx]!.socket;
        for (const frame of sock.sent) {
          if (frame.type === "q:mutate" && typeof frame.id === "string") {
            // Check per-socket uniqueness and cross-socket non-replay
            const key = `${sIdx}:${frame.id}`;
            if (!seenMutateIds.has(key)) {
              // Ensure no OTHER socket ever sent this mutation id
              for (const existing of seenMutateIds) {
                const [, existingId] = existing.split(":");
                expect(existingId, `replayed mutation ${frame.id}: ${ctx}`).not.toBe(frame.id);
              }
              seenMutateIds.add(key);
            }
          }
        }
      }

      // Every settled mutation that was actually transmitted on the wire cannot report "unavailable"
      // (it must resolve, reject as "rejected" from q:error, or reject as "unknown-outcome").
      for (const op of ops) {
        if (op.kind === "mutation" && op.sentFrameId !== null && op.settled && op.errorKind) {
          expect(
            op.errorKind === "unknown-outcome" || op.errorKind === "rejected",
            `sent mutation ${op.sentFrameId} failed with ${op.errorKind}: ${ctx}`
          ).toBe(true);
        }
      }
    }

    for (let step = 0; step < steps; step++) {
      const roll = rng();
      const activeSocket = currentSocket();

      if (roll < 0.08) {
        trace.push("connect");
        const p = client.connect();
        p.catch(() => {});
        await flushMicrotasks();
      } else if (roll < 0.14 && pendingOpens.length > 0) {
        // Settle a pending open() promise — possibly an older superseded one!
        const idx = Math.floor(rng() * pendingOpens.length);
        const [entry] = pendingOpens.splice(idx, 1);
        const outcome = rng();
        if (outcome < 0.75) {
          trace.push(`open.resolve(gen=${entry!.gen},cur=${currentGen})`);
          const sock = new Socket();
          sockets.push({ socket: sock, gen: entry!.gen });
          entry!.resolve(sock);
          await flushMicrotasks();
          if (entry!.gen < currentGen || endedState !== null) {
            expect(sock.readyState).toBe(3);
          }
        } else if (outcome < 0.92) {
          trace.push(`open.reject(gen=${entry!.gen})`);
          entry!.reject(new Error("dial failed"));
          await flushMicrotasks();
        } else {
          trace.push(`open.rejectAuth(gen=${entry!.gen})`);
          entry!.reject(new RuntimeError("rejected", "revoked on dial"));
          await flushMicrotasks();
        }
      } else if (roll < 0.2 && activeSocket && activeSocket.readyState === 0) {
        trace.push("socket.open");
        activeSocket.open();
        await flushMicrotasks();
      } else if (roll < 0.25 && activeSocket && activeSocket.readyState === 1) {
        const wasConnected = client.isConnected();
        const type = rng() < 0.5 ? "connected" : "authenticated";
        trace.push(type);
        activeSocket.message({ type });
        await flushMicrotasks();

        // Check numbered stream reconnect resume cursor (MUST send `after: lastSeq` on reconnect)
        if (!wasConnected && client.isConnected()) {
          for (const [key, lastSeq] of streamCursor.entries()) {
            const liveListener = listeners.find((l) => l.active && l.key === key && !l.refused);
            if (!liveListener) continue;
            const subFrames = activeSocket.sent.filter(
              (f) =>
                f.type === "q:subscribe" &&
                f.resource === liveListener.stream &&
                JSON.stringify(f.params ?? {}) === JSON.stringify(liveListener.filter)
            );
            const lastFrame = subFrames.at(-1);
            expect(
              lastFrame?.after,
              `missing/wrong resume cursor for ${key} (seed=${seed} step=${step})`
            ).toBe(lastSeq);
          }
        }
      } else if (roll < 0.3 && activeSocket && activeSocket.readyState === 1) {
        trace.push("server_reconnecting");
        activeSocket.message({ type: "server_reconnecting", serverDisconnectedAt: Date.now() });
        await flushMicrotasks();
      } else if (roll < 0.36 && activeSocket && activeSocket.readyState !== 3) {
        const code = rng() < 0.85 ? 1006 : rng() < 0.5 ? 4001 : 4003;
        trace.push(`close(${code})`);
        activeSocket.close(code);
        await flushMicrotasks();
      } else if (roll < 0.43) {
        const resource = pick(rng, resources);
        const params = pick(rng, paramSets);
        const key = `${resource}:${params.scope}`;
        trace.push(`sub(${key})`);
        const record: SubRecord = {
          key,
          resource,
          params: { ...params },
          unsubscribe: () => {},
          snapshots: [],
          deltas: 0,
          active: endedState === null,
        };
        record.unsubscribe = client.subscribe(
          resource,
          params,
          (data) => record.snapshots.push(data),
          () => record.deltas++
        );
        subs.push(record);
      } else if (roll < 0.49) {
        const active = subs.filter((s) => s.active);
        if (active.length > 0) {
          const target = pick(rng, active);
          trace.push(`unsub(${target.key})`);
          target.active = false;
          target.unsubscribe();
          // Idempotent double unsubscribe must be safe
          target.unsubscribe();
        }
      } else if (
        roll < 0.55 &&
        activeSocket &&
        activeSocket.readyState === 1 &&
        client.isConnected()
      ) {
        const active = subs.filter((s) => s.active);
        if (active.length > 0) {
          const target = pick(rng, active);
          const wireId = latestWireSubId(activeSocket, target.resource, target.params);
          if (wireId) {
            if (rng() < 0.6) {
              trace.push(`snapshot(${wireId})`);
              activeSocket.message({ type: "q:snapshot", id: wireId, data: { step } });
            } else {
              trace.push(`delta(${wireId})`);
              activeSocket.message({
                type: "q:delta",
                id: wireId,
                upserted: [{ id: String(step) }],
                removed: [],
              });
            }
          }
        }
      } else if (roll < 0.62) {
        const stream = pick(rng, streams);
        const filter = pick(rng, filterSets);
        const key = `${stream}:${filter.sessionId}`;
        trace.push(`listen(${key})`);
        const record: ListenerRecord = {
          key,
          stream,
          filter: { ...filter },
          unlisten: () => {},
          events: [],
          replays: [],
          resets: 0,
          subscribedCount: 0,
          refused: false,
          active: endedState === null,
        };
        record.unlisten = client.listen(stream, filter, (data) => record.events.push(data), {
          onReplay: (data) => record.replays.push(data),
          onReset: () => record.resets++,
          onSubscribed: () => record.subscribedCount++,
          onRefused: () => {
            record.refused = true;
            record.active = false;
          },
        });
        listeners.push(record);
      } else if (roll < 0.67) {
        const active = listeners.filter((l) => l.active);
        if (active.length > 0) {
          const target = pick(rng, active);
          trace.push(`unlisten(${target.key})`);
          target.active = false;
          target.unlisten();
          if (!listeners.some((l) => l.active && l.key === target.key)) {
            streamCursor.delete(target.key);
          }
        }
      } else if (
        roll < 0.74 &&
        activeSocket &&
        activeSocket.readyState === 1 &&
        client.isConnected()
      ) {
        const active = listeners.filter((l) => l.active);
        if (active.length > 0) {
          const target = pick(rng, active);
          const wireId = latestWireSubId(activeSocket, target.stream, target.filter);
          if (wireId) {
            const subRoll = rng();
            if (subRoll < 0.35) {
              const nextSeq = (streamCursor.get(target.key) ?? 0) + 1;
              streamCursor.set(target.key, nextSeq);
              trace.push(`q:event(${wireId}#${nextSeq})`);
              activeSocket.message({ type: "q:event", id: wireId, seq: nextSeq, data: { step } });
            } else if (subRoll < 0.65) {
              const nextSeq = (streamCursor.get(target.key) ?? 0) + 1;
              streamCursor.set(target.key, nextSeq);
              trace.push(`q:subscribed(${wireId}#${nextSeq})`);
              activeSocket.message({ type: "q:subscribed", id: wireId, seq: nextSeq });
            } else if (subRoll < 0.85) {
              const nextSeq = (streamCursor.get(target.key) ?? 0) + 5;
              streamCursor.set(target.key, nextSeq);
              trace.push(`q:reset(${wireId}#${nextSeq})`);
              activeSocket.message({ type: "q:reset", id: wireId, seq: nextSeq });
            } else {
              trace.push(`q:error:stream(${wireId})`);
              activeSocket.message({ type: "q:error", id: wireId, message: "stream refused" });
              for (const l of listeners) {
                if (l.key === target.key) l.active = false;
              }
              streamCursor.delete(target.key);
            }
          }
        }
      } else if (roll < 0.8) {
        const isMutation = rng() < 0.5;
        const sockBefore = currentSocket();
        const sentBefore = sockBefore?.sent.length ?? 0;
        const op: OpRecord = {
          kind: isMutation ? "mutation" : "request",
          sentFrameId: null,
          startedWhileOnline: client.isConnected(),
          settled: false,
        };
        ops.push(op);
        trace.push(isMutation ? "mutate" : "request");
        const promise = isMutation
          ? client.sendMutate("doThing", { step }, 60)
          : client.sendRequest("getThing", { step }, { timeoutMs: 60 });
        if (sockBefore && sockBefore.sent.length > sentBefore) {
          const sent = sockBefore.sent.at(-1);
          if (sent && typeof sent.id === "string") op.sentFrameId = sent.id;
        }
        promise.then(
          (val) => {
            op.settled = true;
            op.resolvedValue = val;
          },
          (err: unknown) => {
            op.settled = true;
            op.errorKind = err instanceof RuntimeError ? err.kind : "other";
          }
        );
        await flushMicrotasks();
      } else if (
        roll < 0.86 &&
        activeSocket &&
        activeSocket.readyState === 1 &&
        client.isConnected()
      ) {
        // Answer an in-flight op or ping
        const inFlight = activeSocket.sent.filter(
          (f) =>
            (f.type === "q:request" || f.type === "q:mutate" || f.type === "ping") &&
            typeof f.id === "string"
        );
        if (inFlight.length > 0) {
          const frame = pick(rng, inFlight);
          if (frame.type === "ping") {
            trace.push(`pong(${frame.id})`);
            activeSocket.message({ type: "pong", id: frame.id });
          } else if (rng() < 0.25) {
            // Mismatched response kind must NOT settle an in-flight op
            const wrongType = frame.type === "q:request" ? "q:mutate_result" : "q:response";
            const matchingOp = ops.find((o) => o.sentFrameId === frame.id);
            const settledBefore = matchingOp?.settled ?? true;
            trace.push(`mismatch(${wrongType}:${frame.id})`);
            activeSocket.message({ type: wrongType, id: frame.id, data: "wrong", ok: true });
            await flushMicrotasks();
            if (matchingOp && !settledBefore) {
              expect(
                matchingOp.settled,
                `mismatched ${wrongType} settled ${matchingOp.kind} ${frame.id} (seed=${seed} step=${step})`
              ).toBe(false);
            }
          } else if (rng() < 0.8) {
            trace.push(`reply(${frame.id})`);
            activeSocket.message(
              frame.type === "q:request"
                ? { type: "q:response", id: frame.id, data: { ok: true } }
                : { type: "q:mutate_result", id: frame.id, ok: true }
            );
          } else {
            trace.push(`q:error:op(${frame.id})`);
            activeSocket.message({ type: "q:error", id: frame.id, message: "bad op" });
          }
          await flushMicrotasks();
        }
      } else if (roll < 0.91) {
        // Stale socket interference — events on any older-generation socket MUST NOT mutate client state
        const staleEntries = sockets.filter((s) => s.gen < currentGen);
        if (staleEntries.length > 0) {
          const stale = pick(rng, staleEntries).socket;
          const stateBefore = client.getState();
          const diagBefore = client.diagnostics();
          trace.push("stale_interference");
          stale.emit("open");
          stale.message({ type: "connected" });
          stale.message({ type: "auth_failed", message: "stale" });
          stale.emit("close", { code: 4001, reason: "stale" });
          await flushMicrotasks();
          expect(
            client.getState(),
            `stale socket changed state: ${trace.slice(-6).join("->")}`
          ).toBe(stateBefore);
          expect(client.diagnostics().pending).toBe(diagBefore.pending);
        }
      } else if (roll < 0.95) {
        if (rng() < 0.5) {
          trace.push("wake");
          client.wake();
        } else {
          trace.push("forceReconnect");
          client.forceReconnect();
        }
        await flushMicrotasks();
      } else if (roll < 0.985) {
        const dt = 10 + Math.floor(rng() * 120);
        trace.push(`tick(${dt})`);
        await vi.advanceTimersByTimeAsync(dt);
        await flushMicrotasks();
      } else if (step > steps * 0.6) {
        if (rng() < 0.7) {
          trace.push("dispose");
          client.dispose();
        } else if (activeSocket && activeSocket.readyState === 1) {
          trace.push("auth_failed");
          activeSocket.message({ type: "auth_failed", message: "revoked" });
        }
        await flushMicrotasks();
      }

      checkInvariants(step);
    }

    // Final disposal + settle any remaining pending opens -> must immediately close & never leak
    client.dispose();
    await flushMicrotasks();
    while (pendingOpens.length > 0) {
      const stale = new Socket();
      pendingOpens.shift()!.resolve(stale);
      await flushMicrotasks();
      expect(stale.readyState).toBe(3);
    }
    const countAfterDispose = sockets.length;
    await vi.advanceTimersByTimeAsync(60_000);
    await flushMicrotasks();
    expect(sockets.length).toBe(countAfterDispose);
    expect(socketCountAtEnd).toBeGreaterThanOrEqual(0);
    expect(client.diagnostics().subscriptions).toBe(0);
    expect(client.diagnostics().pending).toBe(0);
    expect(disposeCallbacks).toBe(1);
    expect(authFailureCalls).toBeLessThanOrEqual(1);
    expect(stateHistory.length).toBeGreaterThanOrEqual(0);
  })();
}

describe("RuntimeClient model-based state-machine simulation", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("preserves connection, deduplication, generation-fencing, write-safety, and disposal invariants across 150 seeded schedules", async () => {
    for (let seed = 1; seed <= 150; seed++) {
      await runSchedule(seed, 55);
      vi.clearAllTimers();
    }
  });
});
