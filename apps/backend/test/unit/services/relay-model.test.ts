import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "@shared/schema";
import { RELAY_PING, RELAY_PONG, type RelayFrame } from "@shared/types/relay";

type Handler = (...args: unknown[]) => void;

interface MockSocket {
  url: string;
  protocols: string[];
  readyState: number;
  handlers: Map<string, Handler>;
  frames: unknown[];
  close: ReturnType<typeof vi.fn>;
  terminate: ReturnType<typeof vi.fn>;
  ping: ReturnType<typeof vi.fn>;
}

const transport = vi.hoisted(() => ({
  sockets: [] as MockSocket[],
  query: vi.fn(),
  unsubscribe: vi.fn(),
  invalidate: vi.fn(),
  session: {
    cloudUrl: "https://cloud.test",
    sessionToken: "tok-a-1",
    accountId: "user_a",
  } as { cloudUrl: string; sessionToken: string; accountId: string } | null,
  remoteAccess: true,
  requireApproval: false,
  removed: new Set<string>(),
  obtainHostTicket: vi.fn(),
  admitAssistant: vi.fn(),
  db: null as Database.Database | null,
}));

vi.mock("ws", () => ({
  WebSocket: class {
    static OPEN = 1;
    static CONNECTING = 0;
    static CLOSED = 3;
    readyState = 0;
    handlers = new Map<string, Handler>();
    frames: unknown[] = [];
    close = vi.fn((code = 1000, reason = "") => {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.handlers.get("close")?.(code, reason);
    });
    terminate = vi.fn(() => {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.handlers.get("close")?.(1006, "");
    });
    ping = vi.fn();
    constructor(
      readonly url: string,
      readonly protocols: string[]
    ) {
      transport.sockets.push(this as unknown as MockSocket);
    }
    on(event: string, handler: Handler) {
      this.handlers.set(event, handler);
    }
    send(data: string | Uint8Array) {
      if (this.readyState !== 1) throw new Error("socket not open");
      const text = String(data);
      this.frames.push(text === RELAY_PING ? text : JSON.parse(text));
    }
  },
}));

vi.mock("../../../src/lib/database", () => ({
  canonicalDatabaseFile: () => ":memory:",
  getDatabase: () => transport.db!,
}));

vi.mock("../../../src/services/settings.service", () => ({
  getSetting: (key: string) =>
    key === "remote_access_enabled"
      ? transport.remoteAccess
      : key === "remote_require_approval"
        ? transport.requireApproval
        : key === "server_name"
          ? "TestMac"
          : null,
}));

vi.mock("../../../src/services/remote-machine.service", () => ({
  currentAccountSession: () => transport.session,
  getMachineId: (accountId: string) => `machine-${accountId}`,
  obtainHostTicket: (...args: unknown[]) => transport.obtainHostTicket(...args),
  isMachineRemoved: (accountId: string) => transport.removed.has(accountId),
  forgetRemovedMachine: (accountId: string) => transport.removed.delete(accountId),
  MachineRemovedError: class MachineRemovedError extends Error {
    constructor() {
      super("This computer was removed from your Deus account.");
    }
  },
  CloudRequestError: class CloudRequestError extends Error {
    constructor(
      readonly status: number,
      message: string
    ) {
      super(message);
    }
  },
}));

vi.mock(import("../../../src/services/assistants"), async (original) => ({
  ...(await original()),
  admitAssistant: (...args: unknown[]) => transport.admitAssistant(...args),
}));

vi.mock("../../../src/services/query-engine", () => ({
  handleFrame: transport.query,
  removeSubs: transport.unsubscribe,
  invalidate: transport.invalidate,
}));

import {
  disconnectFromRelay,
  getRelayStatus,
  relayClientCount,
  probeRelayTunnel,
  reconcileRelay,
} from "../../../src/services/relay.service";
import { _resetRelayLogForTest } from "../../../src/services/relay-log";
import { _clearAll } from "../../../src/services/remote-auth.service";
import { closeAll, setProtocolHandlers } from "../../../src/services/ws.service";
import {
  CloudRequestError,
  MachineRemovedError,
} from "../../../src/services/remote-machine.service";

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

async function flushMicrotasks(rounds = 5) {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

describe("Relay tunnel model-based state-machine simulation", () => {
  beforeEach(() => {
    setProtocolHandlers(transport.query, transport.unsubscribe);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    // Keep scheduleReconnect() jitter deterministic across runs for a given seed.
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    vi.useFakeTimers({ now: 1_700_000_000_000 });
    transport.sockets.length = 0;
    transport.removed.clear();
    transport.db = new Database(":memory:");
    transport.db.exec(SCHEMA_SQL);
    transport.remoteAccess = true;
    transport.requireApproval = false;
    transport.session = {
      cloudUrl: "https://cloud.test",
      sessionToken: "tok-a-1",
      accountId: "user_a",
    };
    _resetRelayLogForTest();
    _clearAll();
  });

  afterEach(() => {
    disconnectFromRelay();
    closeAll();
    if (transport.db?.open) transport.db.close();
    transport.db = null;
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("enforces account isolation, stale-socket fencing, assistant race safety, and clean teardown across 120 seeded schedules", async () => {
    const accounts = ["user_a", "user_b"] as const;
    // Coverage counters ensure the fuzzer genuinely exercises every critical state transition
    // rather than idling disconnected.
    let connectedSteps = 0;
    let crossAccountAttempts = 0;
    let staleOnConnectedSteps = 0;
    let resetsWithLiveClients = 0;

    for (let seed = 1; seed <= 120; seed++) {
      disconnectFromRelay();
      closeAll();
      vi.clearAllTimers();
      transport.sockets.length = 0;
      transport.removed.clear();
      transport.remoteAccess = true;
      transport.requireApproval = false;
      transport.session = {
        cloudUrl: "https://cloud.test",
        sessionToken: `tok-a-${seed}`,
        accountId: "user_a",
      };

      const rng = mulberry32(seed);
      const trace: string[] = [];

      const pendingTickets: Array<{
        accountId: string;
        signal: AbortSignal;
        resolve: (val: { machineId: string; ticket: string }) => void;
        reject: (err: Error) => void;
      }> = [];

      const pendingAssistants: Array<{
        clientId: string;
        accountId: string;
        resolve: (val: unknown) => void;
        reject: (err: Error) => void;
      }> = [];

      let ticketCalls = 0;
      transport.obtainHostTicket.mockImplementation(
        (session: { accountId: string }, _name: string, signal: AbortSignal) => {
          ticketCalls++;
          return new Promise((resolve, reject) => {
            pendingTickets.push({
              accountId: session.accountId,
              signal,
              resolve,
              reject,
            });
          });
        }
      );

      transport.admitAssistant.mockImplementation(
        (_token: string, opts: { accountId: string; machineId: string }) =>
          new Promise((resolve, reject) => {
            pendingAssistants.push({
              clientId: `asst-${pendingAssistants.length}`,
              accountId: opts.accountId,
              resolve,
              reject,
            });
          })
      );

      // Kick off initial dial so schedules spend most steps exercising live tunnel transitions.
      reconcileRelay();
      await flushMicrotasks();

      let clientSeq = 0;
      const connectedClientIds = new Set<string>();

      function latestOpenSocket(): MockSocket | undefined {
        const sock = transport.sockets.at(-1);
        return sock && sock.readyState !== 3 ? sock : undefined;
      }

      function assertInvariants(step: number) {
        const status = getRelayStatus();
        const ctx = `seed=${seed} step=${step} state=${status.state} trace=${trace.slice(-8).join(" -> ")}`;

        // 1. State / connected agreement
        expect(status.connected, ctx).toBe(status.state === "connected");

        // 2. When off, signed_out, or removed: zero clients and no live open socket
        if (status.state === "off" || status.state === "signed_out" || status.state === "removed") {
          expect(relayClientCount(), `clients leaked while ${status.state}: ${ctx}`).toBe(0);
          const openSockets = transport.sockets.filter((s) => s.readyState === 1);
          expect(openSockets.length, `open socket leaked while ${status.state}: ${ctx}`).toBe(0);
        }

        // 3. At most ONE non-closed socket exists at any instant
        const nonClosed = transport.sockets.filter((s) => s.readyState !== 3);
        expect(nonClosed.length, `multiple live sockets: ${ctx}`).toBeLessThanOrEqual(1);

        // 4. Every auth_response(allowed: true) on any socket must belong to the account that socket served
        for (const sock of transport.sockets) {
          const expectedMachine = sock.url.split("/api/servers/")[1]?.split("/tunnel")[0];
          const expectedAccount = expectedMachine?.replace(/^machine-/, "");
          for (const frame of sock.frames) {
            if (
              typeof frame === "object" &&
              frame !== null &&
              (frame as { type?: string }).type === "auth_response" &&
              (frame as { allowed?: boolean }).allowed === true
            ) {
              const cid = (frame as { clientId: string }).clientId;
              // Clients encoded as `c-<account>-<seq>` must never be allowed on another account's tunnel
              const clientAccount = cid.split("-")[1];
              if (clientAccount && expectedAccount) {
                expect(
                  clientAccount,
                  `CROSS-ACCOUNT ADMISSION: client ${cid} admitted on ${expectedAccount} tunnel (${ctx})`
                ).toBe(expectedAccount);
              }
            }
          }
        }
      }

      for (let step = 0; step < 50; step++) {
        const roll = rng();
        const sock = latestOpenSocket();
        const statusBefore = getRelayStatus();
        if (statusBefore.connected) connectedSteps++;

        if (roll < 0.14) {
          // Mutate settings / account and reconcile
          const sub = rng();
          if (relayClientCount() > 0 && sub < 0.75) resetsWithLiveClients++;
          if (sub < 0.25) {
            transport.remoteAccess = !transport.remoteAccess;
            trace.push(`toggle(${transport.remoteAccess})`);
            reconcileRelay({ restart: transport.remoteAccess });
          } else if (sub < 0.55) {
            const nextAcct = pick(rng, accounts);
            transport.session = {
              cloudUrl: "https://cloud.test",
              sessionToken: `tok-${nextAcct}-${step}`,
              accountId: nextAcct,
            };
            trace.push(`account(${nextAcct})`);
            reconcileRelay();
          } else if (sub < 0.78) {
            transport.session = null;
            trace.push("signOut");
            reconcileRelay();
          } else {
            transport.requireApproval = rng() < 0.25;
            trace.push(`requireApproval(${transport.requireApproval})`);
            reconcileRelay();
          }
          await flushMicrotasks();
        } else if (roll < 0.34 && pendingTickets.length > 0) {
          // Resolve or reject an in-flight ticket request (possibly aborted/stale!)
          const idx = Math.floor(rng() * pendingTickets.length);
          const [ticket] = pendingTickets.splice(idx, 1);
          const outcome = rng();
          if (outcome < 0.75) {
            trace.push(`ticket.ok(${ticket!.accountId},aborted=${ticket!.signal.aborted})`);
            ticket!.resolve({
              machineId: `machine-${ticket!.accountId}`,
              ticket: `jwt-${step}`,
            });
          } else if (outcome < 0.86) {
            trace.push("ticket.401");
            ticket!.reject(new CloudRequestError(401, "Expired"));
          } else if (outcome < 0.93) {
            trace.push("ticket.removed");
            transport.removed.add(ticket!.accountId);
            ticket!.reject(new MachineRemovedError());
          } else {
            trace.push("ticket.netErr");
            ticket!.reject(new Error("network down"));
          }
          await flushMicrotasks();
        } else if (roll < 0.46 && sock && sock.readyState === 0) {
          trace.push("socket.open");
          sock.readyState = 1;
          sock.handlers.get("open")?.();
          await flushMicrotasks();
        } else if (roll < 0.56 && sock && sock.readyState === 1 && !statusBefore.connected) {
          const hostPing = rng() < 0.5;
          trace.push(`registered(hostPing=${hostPing})`);
          const frame: RelayFrame = { type: "registered", hostPing };
          sock.handlers.get("message")?.(JSON.stringify(frame));
          await flushMicrotasks();
        } else if (roll < 0.74 && sock && sock.readyState === 1) {
          // Client connects (same account, wrong account, or assistant token!)
          const currentAcct = getRelayStatus().accountId ?? "user_a";
          const wrongAcct = currentAcct === "user_a" ? "user_b" : "user_a";
          const isCrossAccount = rng() >= 0.7;
          const targetAcct = isCrossAccount ? wrongAcct : currentAcct;
          if (isCrossAccount) crossAccountAttempts++;
          const cid = `c-${targetAcct}-${++clientSeq}`;
          const isAssistant = rng() < 0.25;
          connectedClientIds.add(cid);
          trace.push(`clientConnect(${cid},${isAssistant ? "asst" : "acct"})`);
          const frame: RelayFrame = isAssistant
            ? {
                type: "client_connected",
                clientId: cid,
                accountId: targetAcct,
                // Deus Cloud sends a three-part token without a mode.
                deviceToken: "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1In0.sig",
              }
            : {
                type: "client_connected",
                clientId: cid,
                accountId: targetAcct,
                deviceToken: "",
                mode: "account",
                deviceName: "Safari",
              };
          sock.handlers.get("message")?.(JSON.stringify(frame));
          await flushMicrotasks();
        } else if (roll < 0.78 && pendingAssistants.length > 0) {
          const idx = Math.floor(rng() * pendingAssistants.length);
          const [pending] = pendingAssistants.splice(idx, 1);
          if (rng() < 0.7) {
            trace.push(`asst.ok(${pending!.accountId})`);
            pending!.resolve({
              kind: "assistant",
              clientId: pending!.clientId,
              host: { accountId: pending!.accountId, machineId: `machine-${pending!.accountId}` },
              admittedAs: "operate",
              endsAt: Date.now() + 60_000,
            });
          } else {
            trace.push("asst.fail");
            pending!.reject(new Error("jwks fetch failed"));
          }
          await flushMicrotasks();
        } else if (roll < 0.83 && sock && sock.readyState === 1 && connectedClientIds.size > 0) {
          const cid = pick(rng, [...connectedClientIds]);
          connectedClientIds.delete(cid);
          trace.push(`clientDisconnect(${cid})`);
          sock.handlers.get("message")?.(
            JSON.stringify({ type: "client_disconnected", clientId: cid })
          );
          await flushMicrotasks();
        } else if (roll < 0.88 && sock && sock.readyState === 1) {
          const sub = rng();
          if (sub < 0.4) {
            trace.push("RELAY_PONG");
            sock.handlers.get("message")?.(RELAY_PONG);
          } else if (sub < 0.7) {
            trace.push("pong");
            sock.handlers.get("pong")?.();
          } else {
            trace.push("probe");
            probeRelayTunnel();
          }
          await flushMicrotasks();
        } else if (roll < 0.89 && sock) {
          const displaced = rng() < 0.25;
          trace.push(displaced ? "close(DISPLACED)" : "close(1006)");
          sock.readyState = 3;
          sock.handlers.get("close")?.(1006, displaced ? "New tunnel connection" : "dropped");
          await flushMicrotasks();
        } else if (roll < 0.97 && transport.sockets.length > 1) {
          // Stale socket interference — MUST have zero effect on status or current clients
          const stale = transport.sockets[Math.floor(rng() * (transport.sockets.length - 1))]!;
          const before = getRelayStatus();
          const clientsBefore = relayClientCount();
          if (before.connected) staleOnConnectedSteps++;
          trace.push("stale_socket_event");
          stale.handlers.get("open")?.();
          stale.handlers.get("message")?.(JSON.stringify({ type: "registered", hostPing: true }));
          stale.handlers.get("close")?.(1006, "stale");
          await flushMicrotasks();
          expect(
            getRelayStatus().state,
            `stale socket changed state: ${trace.slice(-6).join("->")}`
          ).toBe(before.state);
          expect(relayClientCount()).toBe(clientsBefore);
        } else {
          const dt = pick(rng, [5_000, 15_000, 30_000, 70_000]);
          trace.push(`tick(${dt}ms)`);
          await vi.advanceTimersByTimeAsync(dt);
          await flushMicrotasks();
        }

        assertInvariants(step);
      }

      // Teardown invariant: after disconnectFromRelay, zero clients and zero further dials over 2 min
      disconnectFromRelay();
      await flushMicrotasks();
      const statusAfter = getRelayStatus();
      expect(relayClientCount()).toBe(0);
      expect(statusAfter.connected).toBe(false);
      const ticketsAtTeardown = ticketCalls;
      const socketsAtTeardown = transport.sockets.length;
      await vi.advanceTimersByTimeAsync(120_000);
      await flushMicrotasks();
      expect(ticketCalls).toBe(ticketsAtTeardown);
      expect(transport.sockets.length).toBe(socketsAtTeardown);
    }

    // Coverage gates: verify the fuzzer actually reached live states, cross-account
    // rejections, stale-socket interference while connected, and teardown with live clients.
    expect(connectedSteps).toBeGreaterThan(200);
    expect(crossAccountAttempts).toBeGreaterThan(50);
    expect(staleOnConnectedSteps).toBeGreaterThan(10);
    expect(resetsWithLiveClients).toBeGreaterThan(10);
  });
});
