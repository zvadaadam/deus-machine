import { mkdtemp, rm, writeFile, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { decodeChunk, MAX_CHUNK_BYTES } from "@shared/tunnel";
import {
  RELAY_PING,
  RELAY_PONG,
  RELAY_PROTOCOL,
  type RelayFrame,
  type ServerFrame,
} from "@shared/types/relay";

type Handler = (...args: unknown[]) => void;

const transport = vi.hoisted(() => ({
  sockets: [] as Array<{
    url: string;
    protocols: string[];
    handlers: Map<string, Handler>;
    frames: unknown[];
    readyState: number;
    close: ReturnType<typeof vi.fn>;
    terminate: ReturnType<typeof vi.fn>;
    ping: ReturnType<typeof vi.fn>;
    options?: { handshakeTimeout?: number };
  }>,
  query: vi.fn(),
  opened: vi.fn<(file: FileHandle) => void>(),
  binary: vi.fn<(data: Uint8Array, done: (error?: Error) => void) => void>(),
  unsubscribe: vi.fn(),
  /** The live reads told to answer again (`invalidate`): how a device list change reaches clients. */
  invalidate: vi.fn(),
  device: {
    id: "phone",
    name: "Phone",
    token_hash: "hash",
    account_id: "user_a",
    machine_id: "0123456789abcdef",
  } as {
    id: string;
    name: string;
    token_hash: string;
    account_id: string | null;
    machine_id: string | null;
  },
  deleted: false,
  run: vi.fn(),
  session: { cloudUrl: "https://cloud.test", sessionToken: "session-a", accountId: "user_a" } as {
    cloudUrl: string;
    sessionToken: string;
    accountId: string;
  } | null,
  remoteAccess: true,
  requireApproval: false,
  obtainHostTicket: vi.fn(),
  removed: new Set<string>(),
  /** What the assistants service decides for an access token (verified there, see assistants.test.ts). */
  admitAssistant: vi.fn(),
}));

vi.mock("node:fs/promises", async (original) => {
  const disk = await original<typeof import("node:fs/promises")>();
  return {
    ...disk,
    open: async (...args: Parameters<typeof disk.open>) => {
      const descriptor = await disk.open(...args);
      transport.opened(descriptor);
      return descriptor;
    },
  };
});

vi.mock("ws", () => ({
  WebSocket: class {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 1;
    handlers = new Map<string, Handler>();
    frames: unknown[] = [];
    close = vi.fn();
    // Like ws: aborting a handshake emits `close` (1006).
    terminate = vi.fn(() => this.handlers.get("close")?.(1006, ""));
    ping = vi.fn();
    constructor(
      readonly url: string,
      readonly protocols: string[],
      readonly options?: { handshakeTimeout?: number }
    ) {
      transport.sockets.push(this);
    }
    on(event: string, handler: Handler) {
      this.handlers.set(event, handler);
    }
    send(data: string | Uint8Array, options?: { binary: boolean }, done?: (error?: Error) => void) {
      if (options?.binary && typeof data !== "string" && done) {
        transport.binary(data, done);
        return;
      }
      // A Buffer without binary:false becomes a binary WebSocket message.
      if (Buffer.isBuffer(data) && options?.binary !== false) throw new Error("Expected text");
      if (Buffer.byteLength(data) > 32 * 1024 * 1024) {
        this.close(1009, "Message too big");
        return;
      }
      const text = String(data);
      this.frames.push(text === RELAY_PING ? text : JSON.parse(text));
    }
  },
}));
vi.mock("../../../src/lib/database", () => ({
  canonicalDatabaseFile: () => ":memory:",
  getDatabase: () => ({
    prepare: (sql: string) => ({
      get: () => (transport.deleted ? undefined : transport.device),
      run: (...args: unknown[]) => {
        transport.run(sql, ...args);
        if (sql.startsWith("DELETE")) transport.deleted = true;
        return { changes: 1 };
      },
    }),
  }),
}));
vi.mock("../../../src/services/settings.service", () => ({
  getSetting: (key: string) =>
    key === "remote_access_enabled"
      ? transport.remoteAccess
      : key === "remote_require_approval"
        ? transport.requireApproval
        : key === "server_name"
          ? "Studio"
          : null,
}));
vi.mock("../../../src/services/remote-machine.service", () => ({
  currentAccountSession: () => transport.session,
  getMachineId: () => null,
  obtainHostTicket: transport.obtainHostTicket,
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
      message: string,
      readonly code?: string
    ) {
      super(message);
    }
  },
}));
// Only admission is stood in for: which credential is an assistant's is the real check.
vi.mock(import("../../../src/services/assistants"), async (original) => ({
  ...(await original()),
  admitAssistant: transport.admitAssistant,
}));
vi.mock("../../../src/services/query-engine", () => ({
  invalidate: transport.invalidate,
}));

import {
  disconnectFromRelay,
  getRelayStatus,
  relayClientCount,
  probeRelayTunnel,
  reconcileRelay,
} from "../../../src/services/relay.service";
import {
  _resetRelayLogForTest,
  flushRelayLog,
  getRecentRelayEvents,
} from "../../../src/services/relay-log";
import * as auth from "../../../src/services/remote-auth.service";
import {
  addConnection,
  closeAll,
  getConnection,
  handleProtocolMessage,
  sendFrame,
  setProtocolHandlers,
} from "../../../src/services/ws.service";
import {
  CloudRequestError,
  MachineRemovedError,
} from "../../../src/services/remote-machine.service";
import { AssistantRefusedError } from "../../../src/services/assistants";
import { assistantCaller } from "../../helpers";
import { connectedDeviceIds } from "../../../src/services/ws.service";
import { resolveBrowserFile } from "../../../src/services/browser-files";
import { fileHandles } from "../../../src/services/relay-file-handles";

const MACHINE = "0123456789abcdef";
const tunnel = () => transport.sockets.at(-1)!;
const frames = () => tunnel().frames as ServerFrame[];

async function recording() {
  const dir = await mkdtemp(path.join(tmpdir(), "deus-tunnel-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "recording.mp4");
  await writeFile(file, "abc");
  return resolveBrowserFile({ kind: "recording", path: file });
}

function receive(frame: RelayFrame, socket = tunnel()): void {
  socket.handlers.get("message")!(JSON.stringify(frame));
}

/** The connection the relay client's frames reach, as the query engine sees it. */
function connectionOf(clientId: string) {
  receive({ type: "data", clientId, payload: JSON.stringify({ type: "q:request", id: "r" }) });
  const [connectionId] = transport.query.mock.calls.at(-1) as [string];
  return getConnection(connectionId);
}

async function openTunnel(): Promise<void> {
  reconcileRelay();
  await vi.waitFor(() => expect(transport.sockets.length).toBeGreaterThan(0));
  tunnel().handlers.get("open")!();
  receive({ type: "registered" });
}

let randomSpy: ReturnType<typeof vi.spyOn> | undefined;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  _resetRelayLogForTest(null);
  randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.5);
  auth._clearAll();
  transport.sockets.length = 0;
  transport.deleted = false;
  transport.remoteAccess = true;
  transport.device = {
    id: "phone",
    name: "Phone",
    token_hash: "hash",
    account_id: "user_a",
    machine_id: MACHINE,
  };
  transport.removed.clear();
  transport.session = {
    cloudUrl: "https://cloud.test",
    sessionToken: "session-a",
    accountId: "user_a",
  };
  transport.obtainHostTicket.mockImplementation(async (session: { accountId: string }) => ({
    machineId: MACHINE,
    ticket: `ticket-for-${session.accountId}`,
  }));
  setProtocolHandlers(transport.query, transport.unsubscribe);
  await openTunnel();
  transport.invalidate.mockReset();
});

afterEach(() => {
  disconnectFromRelay();
  closeAll();
  randomSpy?.mockRestore();
  randomSpy = undefined;
  vi.useRealTimers();
});

describe("account-bound tunnel", () => {
  it("answers JSON while a binary send is outstanding and ends the file when ws calls back", async () => {
    vi.useRealTimers();
    const handle = fileHandles.issue("phone", await recording());
    receive({ type: "file_open", streamId: 5, method: "GET", handle, credit: MAX_CHUNK_BYTES });
    await vi.waitFor(() => expect(transport.binary).toHaveBeenCalledOnce());
    const [chunk, done] = transport.binary.mock.calls[0];
    expect(decodeChunk(chunk)).toMatchObject({
      ok: true,
      streamId: 5,
      payload: new TextEncoder().encode("abc"),
    });
    receive({ type: "ping" });
    expect(
      frames()
        .slice(1)
        .map((frame) => frame.type)
    ).toEqual(["file_head", "pong"]);
    done();
    await vi.waitFor(() =>
      expect(frames().at(-1)).toMatchObject({ type: "file_end", streamId: 5 })
    );
  });

  it("closes an open descriptor when its tunnel closes during a send", async () => {
    vi.useRealTimers();
    const handle = fileHandles.issue("phone", await recording());
    receive({ type: "file_open", streamId: 1, method: "GET", handle, credit: MAX_CHUNK_BYTES });
    await vi.waitFor(() => expect(transport.binary).toHaveBeenCalledOnce());
    const [descriptor] = transport.opened.mock.calls[0];
    expect(descriptor.fd).toBeGreaterThanOrEqual(0);
    tunnel().handlers.get("close")!(1006, "");
    await vi.waitFor(() => expect(descriptor.fd).toBe(-1));
    transport.binary.mock.calls[0][1]();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(frames().some((f) => f.type === "file_end")).toBe(false);
  });

  it("retires every device's existing file links when remote access is switched off", async () => {
    const file = await recording();
    const links = ["phone", "tablet"].map((device) => fileHandles.issue(device, file));
    expect(links.every((link) => fileHandles.lookup(link))).toBe(true);
    transport.remoteAccess = false;
    reconcileRelay();
    expect(links.map((link) => fileHandles.lookup(link))).toEqual([undefined, undefined]);
  });

  it("dials with the account's host ticket and registers the name and file route key", () => {
    expect(transport.obtainHostTicket).toHaveBeenCalledWith(
      transport.session,
      "Studio",
      expect.any(AbortSignal)
    );
    expect(tunnel().url).toBe(`wss://relay.deusmachine.ai/api/servers/${MACHINE}/tunnel`);
    expect(tunnel().protocols).toEqual([RELAY_PROTOCOL, "ticket-for-user_a"]);
    expect(frames()).toEqual([
      {
        type: "register",
        serverName: "Studio",
        routeKey: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/),
        hostPing: true,
      },
    ]);
    expect(getRelayStatus()).toMatchObject({
      state: "connected",
      serverId: MACHINE,
      accountId: "user_a",
      // What a person pastes into an assistant: this computer in the account's Deus Cloud.
      assistantUrl: `https://cloud.test/mcp/${MACHINE}`,
    });
  });

  it("waits for a signed-in account and closes when it signs out", () => {
    transport.session = null;
    reconcileRelay();
    expect(tunnel().close).toHaveBeenCalled();
    expect(getRelayStatus()).toMatchObject({
      state: "signed_out",
      serverId: null,
      assistantUrl: null,
    });

    transport.sockets.length = 0;
    reconcileRelay();
    expect(transport.sockets).toHaveLength(0);
  });

  it("pushes connecting on close and connected only after the relay confirms registration", async () => {
    const states: string[] = [];
    transport.invalidate.mockImplementation((resources: string[]) => {
      if (resources.includes("relayStatus")) states.push(getRelayStatus().state);
    });
    tunnel().handlers.get("close")!(1006, "");
    expect(states.at(-1)).toBe("connecting");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(transport.sockets).toHaveLength(2);
    tunnel().handlers.get("open")!();
    expect(states).not.toContain("connected");
    receive({ type: "registered" });
    expect(states.at(-1)).toBe("connected");
  });

  it("replaces the tunnel when the desktop switches accounts; the old socket's events are ignored", async () => {
    const first = tunnel();
    const link = fileHandles.issue("phone", await recording());
    expect(fileHandles.lookup(link)).toBeDefined();
    receive({
      type: "client_connected",
      clientId: "a-phone",
      deviceToken: "t",
      accountId: "user_a",
    });
    expect(relayClientCount()).toBe(1);

    transport.session = {
      cloudUrl: "https://cloud.test",
      sessionToken: "session-b",
      accountId: "user_b",
    };
    reconcileRelay();
    expect(first.close).toHaveBeenCalled();
    expect(fileHandles.lookup(link)).toBeUndefined();
    await vi.waitFor(() => expect(transport.sockets).toHaveLength(2));
    const second = tunnel();
    expect(second.protocols).toEqual([RELAY_PROTOCOL, "ticket-for-user_b"]);
    expect(getRelayStatus().accountId).toBe("user_b");
    expect(relayClientCount()).toBe(0);

    // Neither a late close nor a late registration belongs to the replacement.
    first.handlers.get("close")!(1000, "");
    second.handlers.get("open")!();
    receive({ type: "registered" }, first);
    expect(getRelayStatus()).toMatchObject({ state: "connecting", connected: false });
    receive({ type: "registered" }, second);
    expect(getRelayStatus()).toMatchObject({ state: "connected", connected: true });
  });

  it("abandons a dial still waiting on Deus Cloud when the account switches or signs out", async () => {
    disconnectFromRelay();
    transport.sockets.length = 0;
    const signals: AbortSignal[] = [];
    let issue!: (ticket: { machineId: string; ticket: string }) => void;
    transport.obtainHostTicket.mockImplementationOnce(
      (_session: unknown, _name: string, signal: AbortSignal) =>
        new Promise((resolve) => {
          signals.push(signal);
          issue = resolve;
        })
    );
    reconcileRelay();
    await vi.waitFor(() => expect(signals).toHaveLength(1));

    transport.session = {
      cloudUrl: "https://cloud.test",
      sessionToken: "session-b",
      accountId: "user_b",
    };
    reconcileRelay();
    expect(signals[0].aborted).toBe(true);
    // Account A's ticket arriving late must not open a tunnel for it.
    issue({ machineId: MACHINE, ticket: "late-ticket-for-a" });
    await vi.waitFor(() => expect(transport.sockets).toHaveLength(1));
    expect(tunnel().protocols).toEqual([RELAY_PROTOCOL, "ticket-for-user_b"]);

    transport.obtainHostTicket.mockImplementationOnce(
      (_session: unknown, _name: string, signal: AbortSignal) =>
        new Promise(() => signals.push(signal))
    );
    tunnel().handlers.get("close")!(1006, "");
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    transport.session = null;
    reconcileRelay();
    expect(signals[1].aborted).toBe(true);
    expect(getRelayStatus().state).toBe("signed_out");
  });

  it("keeps the tunnel through a session renewal for the same account", () => {
    transport.session = { ...transport.session!, sessionToken: "session-a-renewed" };
    reconcileRelay();
    expect(transport.sockets).toHaveLength(1);
    expect(tunnel().close).not.toHaveBeenCalled();
  });

  it("retries with a fresh ticket when Deus Cloud is unavailable", async () => {
    disconnectFromRelay();
    transport.sockets.length = 0;
    transport.obtainHostTicket.mockRejectedValueOnce(new Error("Deus Cloud answered 503"));
    reconcileRelay();
    await vi.waitFor(() =>
      expect(getRelayStatus()).toMatchObject({
        state: "connecting",
        error: "Deus Cloud answered 503",
      })
    );
    expect(transport.sockets).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(transport.obtainHostTicket).toHaveBeenCalledTimes(3);
    expect(transport.sockets).toHaveLength(1);
  });
});

describe("tunnel failures", () => {
  it("aborts a stalled connect handshake on our own deadline even if ws ignores handshakeTimeout", async () => {
    tunnel().handlers.get("close")!(1006, "");
    await vi.advanceTimersByTimeAsync(1_000);
    const stalled = tunnel();
    stalled.readyState = 0; // CONNECTING — never emits `open`

    await vi.advanceTimersByTimeAsync(15_000);
    expect(stalled.terminate).toHaveBeenCalledOnce();
    expect(getRelayStatus().error).toBe("Connection to relay timed out");

    await vi.advanceTimersByTimeAsync(2_000);
    expect(transport.sockets).toHaveLength(3);
  });

  it("redials a tunnel that opens but never confirms registration", async () => {
    tunnel().handlers.get("close")!(1006, "");
    await vi.advanceTimersByTimeAsync(1_000);
    tunnel().handlers.get("open")!();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(tunnel().terminate).toHaveBeenCalledOnce();
    expect(getRelayStatus().error).toMatch(/did not confirm registration/);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(transport.sockets).toHaveLength(3);
  });

  it("records refused handshakes from error events (Node and Bun) and redials with a fresh ticket", async () => {
    expect(tunnel().options).toEqual({ handshakeTimeout: 15_000 });
    expect(tunnel().handlers.has("unexpected-response")).toBe(false);

    const nodeRefused = tunnel();
    nodeRefused.handlers.get("error")!(new Error("Unexpected server response: 401"));
    nodeRefused.handlers.get("close")!(1006, "");
    expect(getRelayStatus()).toMatchObject({
      state: "connecting",
      error: "The relay refused this computer (401)",
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(transport.sockets).toHaveLength(2);
    expect(transport.obtainHostTicket).toHaveBeenCalledTimes(2);

    const bunRefused = tunnel();
    bunRefused.handlers.get("error")!(
      new Error("WebSocket connection to 'wss://relay.test/' failed: Expected 101 status code")
    );
    bunRefused.handlers.get("close")!(1002, "");
    expect(getRelayStatus()).toMatchObject({
      state: "connecting",
      error: "The relay refused this computer",
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(transport.sockets).toHaveLength(3);
    expect(transport.obtainHostTicket).toHaveBeenCalledTimes(3);
  });

  it("backs off hard when another Deus app on this computer takes the tunnel", async () => {
    tunnel().handlers.get("close")!(1000, Buffer.from("New tunnel connection"));
    expect(getRelayStatus().error).toMatch(/Another Deus app/);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(transport.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(transport.sockets).toHaveLength(2);
  });

  it("stays off once the account removed this computer, until remote access is turned on", async () => {
    transport.obtainHostTicket.mockImplementationOnce(async () => {
      transport.removed.add("user_a");
      throw new MachineRemovedError();
    });
    tunnel().handlers.get("close")!(1006, "");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(getRelayStatus()).toMatchObject({ state: "removed", serverId: null });
    await vi.advanceTimersByTimeAsync(120_000);
    reconcileRelay();
    expect(transport.sockets).toHaveLength(1);

    reconcileRelay({ restart: true });
    await vi.waitFor(() => expect(transport.sockets).toHaveLength(2));
    expect(transport.removed.has("user_a")).toBe(false);
  });
});

describe("account-bound device grants", () => {
  it("admits a grant paired under the tunnel's account", () => {
    receive({ type: "client_connected", clientId: "c1", deviceToken: "t", accountId: "user_a" });
    expect(frames().at(-1)).toEqual({ type: "auth_response", clientId: "c1", allowed: true });
  });

  it("ignores a wrong token for a device that is already attached", () => {
    receive({ type: "client_connected", clientId: "c1", deviceToken: "t", accountId: "user_a" });
    const device = connectionOf("c1")!;
    expect(device.caller).toEqual({ kind: "relay-device", deviceId: "phone" });

    transport.deleted = true; // The second token would find no grant.
    receive({ type: "client_connected", clientId: "c1", deviceToken: "bad", accountId: "user_a" });
    expect(frames().filter((f) => f.type === "auth_response")).toEqual([
      { type: "auth_response", clientId: "c1", allowed: true },
    ]);
    expect(connectionOf("c1")).toBe(device);
    expect(transport.query).toHaveBeenCalledTimes(2);
  });

  it("admits an escaped text envelope at the byte limit and refuses one more byte", () => {
    const clientId = "phone";
    receive({ type: "client_connected", clientId, deviceToken: "t", accountId: "user_a" });
    const { ws } = connectionOf(clientId)!;

    const limit = 32 * 1024 * 1024 - 4096;
    const envelopeBytes = (payload: string) =>
      Buffer.byteLength(JSON.stringify({ type: "data", clientId, payload }));
    const escaped = '"\\雪'.repeat(1024 * 1024);
    const atLimit = escaped + "a".repeat(limit - envelopeBytes(escaped));
    expect(ws.send(atLimit)).toBeUndefined();
    const accepted = frames().at(-1);
    expect(accepted?.type).toBe("data");
    expect(accepted?.type === "data" && accepted.payload === atLimit).toBe(true);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(() => ws.send(atLimit + "a")).toThrow(`Frame is too large (${limit + 1} bytes)`);
      expect(warn).toHaveBeenCalledExactlyOnceWith(`[Relay] Dropped data (${limit + 1} bytes)`);
    } finally {
      warn.mockRestore();
    }
    expect(frames().at(-1) === accepted).toBe(true);
    expect(tunnel().close).not.toHaveBeenCalled();
  });

  it("keeps both viewers connected when a workspace title exceeds the tunnel limit", () => {
    for (const clientId of ["phone", "tablet"]) {
      receive({ type: "client_connected", clientId, deviceToken: "t", accountId: "user_a" });
    }
    const phone = connectionOf("phone")!;
    const tablet = connectionOf("tablet")!;
    const title = "x".repeat(33 * 1024 * 1024);
    const result = sendFrame(phone.id, { type: "q:response", id: "workspace", data: { title } });
    expect(tunnel().close).not.toHaveBeenCalled();
    expect(result).toBe("too-large");
    const reply = { type: "q:response", id: "repos", data: [] } as const;
    expect(sendFrame(tablet.id, reply)).toBe("sent");
    expect(frames().at(-1)).toEqual({
      type: "data",
      clientId: "tablet",
      payload: JSON.stringify(reply),
    });
  });

  it.each([
    ["paired before account binding", null, "user_a"],
    ["paired under another account", "user_b", "user_a"],
    ["presented by another account", "user_a", "user_b"],
  ])("rejects a grant %s", (_label, grantAccount, viewerAccount) => {
    transport.device = { ...transport.device, account_id: grantAccount };
    receive({
      type: "client_connected",
      clientId: "c1",
      deviceToken: "t",
      accountId: viewerAccount as string,
    });
    expect(frames().at(-1)).toMatchObject({
      type: "auth_response",
      clientId: "c1",
      allowed: false,
    });
  });

  it("binds a relay pairing to the relay-verified account", () => {
    const { code } = auth.generatePairCode();
    receive({ type: "pair_request", pairId: "p1", code, deviceName: "Phone", accountId: "user_a" });
    expect(frames().at(-1)).toMatchObject({ type: "pair_response", pairId: "p1", success: true });
    const insert = transport.run.mock.calls.find(([sql]) => String(sql).includes("INSERT"))!;
    expect(insert.slice(-2)).toEqual(["user_a", MACHINE]);
    // A device was added: the clients showing the list are sent it again.
    expect(transport.invalidate.mock.calls).toEqual([[["pairedDevices"]]]);
  });

  it("retires grants made for a machine the account later removed", () => {
    transport.device = { ...transport.device, machine_id: "fedcba9876543210" };
    receive({ type: "client_connected", clientId: "c1", deviceToken: "t", accountId: "user_a" });
    expect(frames().at(-1)).toMatchObject({ type: "auth_response", allowed: false });
  });

  it("refuses a pairing for an account this computer is not signed in to", () => {
    const { code } = auth.generatePairCode();
    receive({ type: "pair_request", pairId: "p1", code, deviceName: "Phone", accountId: "user_b" });
    expect(frames().at(-1)).toMatchObject({
      type: "pair_response",
      pairId: "p1",
      success: false,
      reason: "This computer is signed in to another Deus account",
    });
    expect(getRecentRelayEvents().map((entry) => entry.event)).not.toContain("client.rejected");
    expect(transport.run).not.toHaveBeenCalled();
    // No device was added, so no list is read again.
    expect(transport.invalidate).not.toHaveBeenCalled();
  });
});

describe("assistants through the relay", () => {
  const JWT = "header.payload.signature";
  const connect = (clientId = "a1", accountId = "user_a") =>
    receive({ type: "client_connected", clientId, deviceToken: JWT, accountId });

  it("verifies the token for this computer and account, then admits an assistant, not a device", async () => {
    transport.admitAssistant.mockResolvedValue({
      ...assistantCaller("read"),
      endsAt: Date.now() + 600_000,
    });
    connect();
    await vi.waitFor(() =>
      expect(frames().at(-1)).toEqual({ type: "auth_response", clientId: "a1", allowed: true })
    );
    expect(transport.admitAssistant).toHaveBeenCalledWith(JWT, {
      accountId: "user_a",
      machineId: MACHINE,
      cloudUrl: "https://cloud.test",
    });
    const connection = connectionOf("a1");
    expect(connection).toMatchObject({
      caller: { ...assistantCaller("read"), endsAt: expect.any(Number) },
    });
    // Not a paired device: it keeps no Mac awake and is not in the device list.
    expect(connectedDeviceIds().size).toBe(0);
    // A device grant never reaches the assistants service.
    expect(transport.run).not.toHaveBeenCalled();
  });

  it("closes the assistant's relay client when its sign-in ends", async () => {
    transport.admitAssistant.mockResolvedValue({
      ...assistantCaller(),
      endsAt: Date.now() + 50,
    });
    connect();
    await vi.waitFor(() =>
      expect(frames().at(-1)).toEqual({
        type: "auth_response",
        clientId: "a1",
        allowed: false,
        reason: "Assistant sign-in expired",
      })
    );
    expect(frames().at(-2)).toEqual({ type: "auth_response", clientId: "a1", allowed: true });
  });

  it("refuses with the reason the check gave", async () => {
    transport.admitAssistant.mockRejectedValue(
      new AssistantRefusedError("The assistant's sign-in has expired.")
    );
    connect();
    await vi.waitFor(() =>
      expect(frames().at(-1)).toEqual({
        type: "auth_response",
        clientId: "a1",
        allowed: false,
        reason: "The assistant's sign-in has expired.",
      })
    );
    expect(getRecentRelayEvents().at(-1)).toMatchObject({
      event: "client.rejected",
      reason: "The assistant's sign-in has expired.",
    });
  });

  it("refuses an assistant the relay names under another account without checking its token", () => {
    connect("a1", "user_b");
    expect(frames().at(-1)).toMatchObject({ type: "auth_response", allowed: false });
    expect(transport.admitAssistant).not.toHaveBeenCalled();
  });

  it("ignores a valid grant after refusing the same client's assistant sign-in", async () => {
    const reason = "The assistant's sign-in has expired.";
    transport.admitAssistant.mockRejectedValueOnce(new AssistantRefusedError(reason));
    connect();
    await vi.waitFor(() => expect(frames().at(-1)).toMatchObject({ allowed: false, reason }));

    receive({ type: "client_connected", clientId: "a1", deviceToken: "t", accountId: "user_a" });
    expect(frames().filter((f) => f.type === "auth_response")).toEqual([
      { type: "auth_response", clientId: "a1", allowed: false, reason },
    ]);
    expect(relayClientCount()).toBe(0);
    expect(transport.run).not.toHaveBeenCalled();
  });

  it("admits nothing for a client that left while its sign-in was checked", async () => {
    let finish!: (value: unknown) => void;
    transport.admitAssistant.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    connect();
    receive({ type: "client_disconnected", clientId: "a1" });
    finish({
      ...assistantCaller(),
      endsAt: Date.now() + 600_000,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(frames().some((f) => f.type === "auth_response")).toBe(false);
  });

  it("keeps the new sign-in when the old check finishes after disconnect and id reuse", async () => {
    const old = Promise.withResolvers<ReturnType<typeof assistantCaller>>();
    transport.admitAssistant
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce(assistantCaller("read", "new"));
    connect();
    receive({ type: "client_disconnected", clientId: "a1" });
    connect();
    await vi.waitFor(() => expect(relayClientCount()).toBe(1));
    const current = connectionOf("a1")!;
    expect(current.caller).toMatchObject({
      kind: "assistant",
      clientId: "new",
      admittedAs: "read",
    });

    old.resolve(assistantCaller("operate", "old"));
    await old.promise;
    expect(frames().filter((f) => f.type === "auth_response")).toEqual([
      { type: "auth_response", clientId: "a1", allowed: true },
    ]);
    expect(relayClientCount()).toBe(1);
    expect(connectionOf("a1")).toBe(current);
    expect(transport.query).toHaveBeenCalledTimes(2);
  });

  it("drops the check if the desktop account changes before the tunnel catches up", async () => {
    const signIn = Promise.withResolvers<ReturnType<typeof assistantCaller>>();
    transport.admitAssistant.mockReturnValue(signIn.promise);
    connect();
    transport.session = { ...transport.session!, accountId: "user_b" };
    signIn.resolve(assistantCaller());
    await signIn.promise;
    expect(relayClientCount()).toBe(0);
    expect(frames().some((f) => f.type === "auth_response")).toBe(false);
  });

  it("ignores a grant for a client whose assistant sign-in is still pending", async () => {
    const signIn = Promise.withResolvers<ReturnType<typeof assistantCaller>>();
    transport.admitAssistant.mockReturnValue(signIn.promise);
    connect();
    receive({ type: "client_connected", clientId: "a1", deviceToken: "t", accountId: "user_a" });
    expect(frames().some((f) => f.type === "auth_response")).toBe(false);
    expect(transport.run).not.toHaveBeenCalled();

    signIn.resolve(assistantCaller("read"));
    await signIn.promise;
    expect(frames().filter((f) => f.type === "auth_response")).toEqual([
      { type: "auth_response", clientId: "a1", allowed: true },
    ]);
    expect(connectionOf("a1")?.caller).toMatchObject({
      kind: "assistant",
      clientId: "claude",
      admittedAs: "read",
    });
    expect(relayClientCount()).toBe(1);
  });

  it("keeps admitting device grants exactly as before", () => {
    receive({ type: "client_connected", clientId: "c1", deviceToken: "t", accountId: "user_a" });
    expect(frames().at(-1)).toEqual({ type: "auth_response", clientId: "c1", allowed: true });
    expect(connectionOf("c1")?.caller).toEqual({ kind: "relay-device", deviceId: "phone" });
    expect(transport.admitAssistant).not.toHaveBeenCalled();
  });
});

describe("relay pairing", () => {
  it("checks the code and answers only once when the relay repeats a request", () => {
    const check = vi.spyOn(auth, "authorizePairing");
    const { code } = auth.generatePairCode();
    const request = {
      type: "pair_request",
      pairId: "p1",
      code,
      deviceName: "Phone",
      accountId: "user_a",
    } as const;
    receive(request);
    receive(request);
    expect(check).toHaveBeenCalledExactlyOnceWith(code, "relay");
    expect(frames().filter((frame) => frame.type === "pair_response")).toMatchObject([
      { pairId: "p1", success: true },
    ]);
  });

  it("asks the browser to try a new code when saving the grant fails", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const failure = new Error("database full");
    transport.run.mockImplementationOnce(() => {
      throw failure;
    });
    const { code } = auth.generatePairCode();
    receive({ type: "pair_request", pairId: "p1", code, deviceName: "Phone", accountId: "user_a" });
    expect(frames().filter((frame) => frame.type === "pair_response")).toEqual([
      {
        type: "pair_response",
        pairId: "p1",
        success: false,
        reason: "This computer could not save the pairing. Try again with a new code.",
      },
    ]);
    expect(log).toHaveBeenCalledWith("[Relay] Could not save the pairing:", failure);
  });

  it("keeps the failed-attempt budget across pair sockets and unlocks after five minutes", () => {
    const { code } = auth.generatePairCode();
    for (let i = 0; i < 10; i++) {
      receive({
        type: "pair_request",
        pairId: `attempt-${i}`,
        code: "WRONG CODE",
        deviceName: "Phone",
        accountId: "user_a",
      });
    }
    receive({
      type: "pair_request",
      pairId: "redial",
      code,
      deviceName: "Phone",
      accountId: "user_a",
    });
    expect(frames().at(-1)).toMatchObject({
      type: "pair_response",
      success: false,
      reason: "Too many failed attempts. Try again later.",
    });
    expect(getRecentRelayEvents().map((entry) => entry.event)).not.toContain("client.rejected");
    expect(transport.run).not.toHaveBeenCalled();
    expect(transport.invalidate).not.toHaveBeenCalled();

    // Keep the relay tunnel alive with normal 30s heartbeats while the 5-minute pairing lockout expires.
    for (let i = 0; i < 10; i++) {
      vi.advanceTimersByTime(30_000);
      receive({ type: "ping" });
    }
    receive({
      type: "pair_request",
      pairId: "after-lockout",
      code: "WRONG CODE",
      deviceName: "Phone",
      accountId: "user_a",
    });
    receive({
      type: "pair_request",
      pairId: "corrected",
      code,
      deviceName: "Phone",
      accountId: "user_a",
    });
    expect(frames().at(-1)).toMatchObject({ type: "pair_response", success: true });
    expect(transport.run).toHaveBeenCalledOnce();
    // Only the pairing that succeeded changed the device list.
    expect(transport.invalidate.mock.calls).toEqual([[["pairedDevices"]]]);
  });
});

describe("device revocation", () => {
  it("disconnects all of the device's transports and rejects buffered frames", async () => {
    const direct = { send: vi.fn(), close: vi.fn() };
    const other = { send: vi.fn(), close: vi.fn() };
    const directId = addConnection(direct, { kind: "local-device", deviceId: "phone" });
    const otherId = addConnection(other, { kind: "local-device", deviceId: "another-phone" });
    receive({
      type: "client_connected",
      clientId: "relay-phone",
      deviceToken: "test-token",
      accountId: "user_a",
    });
    receive({
      type: "data",
      clientId: "relay-phone",
      payload: JSON.stringify({ type: "q:subscribe" }),
    });
    const relayId = transport.query.mock.calls[0][0] as string;
    expect(relayClientCount()).toBe(1);
    expect(transport.run).toHaveBeenCalledWith(
      expect.stringContaining("UPDATE paired_devices"),
      "hash"
    );
    expect(transport.invalidate).not.toHaveBeenCalled();
    transport.invalidate.mockClear();

    expect(auth.revokeDevice("phone")).toBe(true);
    expect(transport.invalidate.mock.calls).toEqual([[["pairedDevices"]]]);
    expect(getConnection(directId)).toBeUndefined();
    expect(getConnection(relayId)).toBeUndefined();
    expect(direct.close).toHaveBeenCalledWith(4001, "Device access revoked");
    expect(transport.unsubscribe.mock.calls).toEqual([[directId], [relayId]]);
    expect(relayClientCount()).toBe(0);
    expect(frames().at(-1)).toEqual({
      type: "auth_response",
      clientId: "relay-phone",
      allowed: false,
      reason: "Device access revoked",
    });

    transport.query.mockClear();
    const frame = { type: "q:mutate", id: "m1", action: "sendMessage", params: {} };
    handleProtocolMessage(directId, frame);
    receive({ type: "data", clientId: "relay-phone", payload: JSON.stringify(frame) });
    expect(transport.query).not.toHaveBeenCalled();
    handleProtocolMessage(otherId, frame);
    expect(transport.query).toHaveBeenCalledWith(otherId, frame);
    expect(other.close).not.toHaveBeenCalled();

    receive({
      type: "client_connected",
      clientId: "redial",
      deviceToken: "test-token",
      accountId: "user_a",
    });
    expect(frames().at(-1)).toMatchObject({
      type: "auth_response",
      clientId: "redial",
      allowed: false,
    });
  });
});

describe("relay client liveness", () => {
  it.each([
    ["an assistant request", "header.payload.signature"],
    ["a paired device", "t"],
  ])("counts %s without pushing relayStatus when it opens or closes", async (_, deviceToken) => {
    transport.admitAssistant.mockResolvedValue({
      ...assistantCaller("read"),
      endsAt: Date.now() + 600_000,
    });
    receive({ type: "client_connected", clientId: "a1", deviceToken, accountId: "user_a" });
    await vi.waitFor(() => expect(relayClientCount()).toBe(1));
    expect(getRelayStatus()).not.toHaveProperty("clients");
    receive({ type: "client_disconnected", clientId: "a1" });
    expect(relayClientCount()).toBe(0);
    expect(transport.invalidate).not.toHaveBeenCalledWith(expect.arrayContaining(["relayStatus"]));
  });

  it("forgets a silent viewer without pushing relayStatus", () => {
    receive({ type: "client_connected", clientId: "phone", deviceToken: "t", accountId: "user_a" });
    expect(relayClientCount()).toBe(1);
    transport.invalidate.mockClear();
    // Relay heartbeats keep the tunnel alive while the viewer itself stays silent for 90s.
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(30_000);
      receive({ type: "ping" });
    }
    expect(getRelayStatus().connected).toBe(true);
    expect(transport.invalidate).not.toHaveBeenCalledWith(expect.arrayContaining(["relayStatus"]));
    expect(relayClientCount()).toBe(0);
  });

  it("answers the probe through a virtual authenticated connection", () => {
    receive({
      type: "client_connected",
      clientId: "phone",
      deviceToken: "test-token",
      accountId: "user_a",
    });
    receive({
      type: "data",
      clientId: "phone",
      payload: JSON.stringify({ type: "ping", id: "probe" }),
    });
    expect(frames().at(-1)).toEqual({
      type: "data",
      clientId: "phone",
      payload: JSON.stringify({ type: "pong", id: "probe" }),
    });
    expect(transport.query).not.toHaveBeenCalled();
  });
});

describe("same-account relay auto-authentication", () => {
  afterEach(() => {
    transport.requireApproval = false;
  });

  it("auto-grants a same-account relay browser without a code and returns a revocable token", () => {
    transport.requireApproval = false;
    receive({
      type: "client_connected",
      clientId: "web-browser-1",
      deviceToken: "",
      accountId: "user_a",
      mode: "account",
      deviceName: "iPhone · Safari",
    });

    const response = frames().at(-1) as Record<string, unknown>;
    expect(response).toEqual({
      type: "auth_response",
      clientId: "web-browser-1",
      allowed: true,
      deviceToken: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(transport.run).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO paired_devices"),
      expect.any(String),
      "iPhone · Safari",
      expect.any(String),
      null,
      "account-auto",
      "user_a",
      "0123456789abcdef"
    );
    expect(relayClientCount()).toBe(1);
  });

  it("ignores an account sign-in after refusing the same client's device token", () => {
    transport.requireApproval = false;
    transport.deleted = true;
    receive({ type: "client_connected", clientId: "web", deviceToken: "bad", accountId: "user_a" });
    transport.deleted = false;
    receive({
      type: "client_connected",
      clientId: "web",
      accountId: "user_a",
      mode: "account",
      deviceToken: "",
    });

    expect(frames().filter((f) => f.type === "auth_response")).toEqual([
      { type: "auth_response", clientId: "web", allowed: false, reason: "Invalid device token" },
    ]);
    expect(transport.run).not.toHaveBeenCalled();
    expect(relayClientCount()).toBe(0);
  });

  it("keeps the same connection and issues only one grant for repeated account sign-in", () => {
    const browser: RelayFrame = {
      type: "client_connected",
      clientId: "web",
      accountId: "user_a",
      mode: "account",
      deviceToken: "",
    };
    receive(browser);
    const id = connectionOf("web")!.id;

    receive(browser);
    expect(transport.run).toHaveBeenCalledOnce();
    expect(frames().filter((f) => f.type === "auth_response")).toEqual([
      { type: "auth_response", clientId: "web", allowed: true, deviceToken: expect.any(String) },
    ]);
    expect(transport.unsubscribe).not.toHaveBeenCalled();
    expect(connectionOf("web")?.id).toBe(id);
    expect(transport.query).toHaveBeenCalledTimes(2);
  });

  it("rejects same-account auto-connect with approval_required when remote_require_approval is enabled", () => {
    transport.requireApproval = true;
    receive({
      type: "client_connected",
      clientId: "web-browser-2",
      deviceToken: "",
      accountId: "user_a",
      mode: "account",
      deviceName: "Mac · Chrome",
    });

    expect(frames().at(-1)).toEqual({
      type: "auth_response",
      clientId: "web-browser-2",
      allowed: false,
      reason: "approval_required",
    });
    expect(relayClientCount()).toBe(0);
  });

  it("rejects account-mode connections from a different account", () => {
    transport.requireApproval = false;
    receive({
      type: "client_connected",
      clientId: "foreign-browser",
      deviceToken: "",
      accountId: "user_b",
      mode: "account",
      deviceName: "Foreign Browser",
    });

    expect(frames().at(-1)).toEqual({
      type: "auth_response",
      clientId: "foreign-browser",
      allowed: false,
      reason: "This computer is signed in to another Deus account",
    });
    expect(relayClientCount()).toBe(0);
  });
});

describe("host-side relay liveness watchdog", () => {
  it("keeps the tunnel alive indefinitely when relay pings arrive every 30s", async () => {
    const original = tunnel();
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
      receive({ type: "ping" }, original);
    }
    expect(original.terminate).not.toHaveBeenCalled();
    expect(transport.sockets).toHaveLength(1);
    expect(getRelayStatus()).toMatchObject({ state: "connected", connected: true });
    // Backward compatibility: host only sends standard register + pong frames.
    expect(frames().every((f) => f.type === "register" || f.type === "pong")).toBe(true);
  });

  it("tears down a silent half-open socket after 75s, clears registered, drops clients, and reconnects", async () => {
    const stale = tunnel();
    receive({ type: "client_connected", clientId: "phone", deviceToken: "t", accountId: "user_a" });
    expect(getRelayStatus()).toMatchObject({ state: "connected", connected: true });
    expect(relayClientCount()).toBe(1);

    // 74s of silence: still open.
    await vi.advanceTimersByTimeAsync(74_000);
    expect(stale.terminate).not.toHaveBeenCalled();
    expect(getRelayStatus().connected).toBe(true);

    // 75s total silence: watchdog tears down the zombie socket.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stale.terminate).toHaveBeenCalledOnce();
    expect(getRelayStatus()).toMatchObject({
      state: "connecting",
      connected: false,
      error: "Connection to relay timed out",
    });
    expect(relayClientCount()).toBe(0);

    // Reconnects cleanly after backoff (stable >60s reset backoff to 1s).
    await vi.advanceTimersByTimeAsync(1_000);
    expect(transport.sockets).toHaveLength(2);
    const fresh = tunnel();
    expect(fresh).not.toBe(stale);
    fresh.handlers.get("open")!();
    receive({ type: "registered" }, fresh);
    expect(getRelayStatus()).toMatchObject({ state: "connected", connected: true });
  });
});

describe("wake probe (probeRelayTunnel)", () => {
  it("is a no-op when remote access is off or signed out", () => {
    transport.remoteAccess = false;
    reconcileRelay();
    transport.sockets.length = 0;
    expect(probeRelayTunnel()).toBe("noop");
    expect(transport.sockets).toHaveLength(0);

    transport.remoteAccess = true;
    transport.session = null;
    reconcileRelay();
    expect(probeRelayTunnel()).toBe("noop");
    expect(transport.sockets).toHaveLength(0);
  });

  it("verifies a healthy tunnel with RFC 6455 ping without disconnecting or sending JSON frames", async () => {
    const live = tunnel();
    const framesBefore = frames().length;

    expect(probeRelayTunnel()).toBe("probing");
    // Second rapid wake call deduplicates instead of thrashing.
    expect(probeRelayTunnel()).toBe("probing");
    expect(live.ping).toHaveBeenCalledOnce();
    expect(frames()).toHaveLength(framesBefore);

    // Relay answers RFC 6455 pong within 5s.
    live.handlers.get("pong")!();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(live.terminate).not.toHaveBeenCalled();
    expect(transport.sockets).toHaveLength(1);
    expect(getRelayStatus()).toMatchObject({ state: "connected", connected: true });
  });

  it("tears down a silent zombie tunnel after 5s wake probe timeout and reconnects immediately", async () => {
    const zombie = tunnel();
    receive({ type: "client_connected", clientId: "phone", deviceToken: "t", accountId: "user_a" });

    expect(probeRelayTunnel()).toBe("probing");
    expect(zombie.ping).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(zombie.terminate).toHaveBeenCalledOnce();
    expect(getRelayStatus()).toMatchObject({
      state: "connecting",
      connected: false,
      error: "Connection to relay timed out after wake",
    });
    expect(relayClientCount()).toBe(0);

    // Backoff was reset on wake teardown, so redial happens after 1s.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(transport.sockets).toHaveLength(2);
  });

  it("cancels reconnect backoff immediately on wake", async () => {
    // Push into long backoff (displaced -> 30s delay).
    tunnel().handlers.get("close")!(1000, Buffer.from("New tunnel connection"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(transport.sockets).toHaveLength(1);

    expect(probeRelayTunnel()).toBe("reconnecting");
    await vi.waitFor(() => expect(transport.sockets).toHaveLength(2));
  });

  it("tears down a handshake stuck across sleep past HANDSHAKE_TIMEOUT_MS", async () => {
    tunnel().handlers.get("close")!(1006, "");
    await vi.advanceTimersByTimeAsync(1_000);
    const stuck = tunnel();
    stuck.readyState = 0; // CONNECTING
    // Simulate clock advancing across sleep without timer firing.
    vi.setSystemTime(Date.now() + 20_000);

    expect(probeRelayTunnel()).toBe("reconnecting");
    expect(stuck.terminate).toHaveBeenCalledOnce();
  });

  it("tears down immediately on wake when wall-clock silence exceeded LIVENESS_TIMEOUT_MS", async () => {
    const slept = tunnel();
    // Simulate a 2-minute sleep where timers froze and no frames arrived.
    vi.setSystemTime(Date.now() + 120_000);

    expect(probeRelayTunnel()).toBe("reconnecting");
    expect(slept.ping).not.toHaveBeenCalled();
    expect(slept.terminate).toHaveBeenCalledOnce();
    expect(getRelayStatus()).toMatchObject({
      state: "connecting",
      connected: false,
      error: "Connection to relay timed out during sleep",
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(transport.sockets).toHaveLength(2);
  });
});

describe("reconnect backoff jitter", () => {
  it("spreads reconnect delays ±20% around the exponential backoff and never exceeds MAX_RECONNECT_DELAY", async () => {
    randomSpy?.mockReturnValue(0);
    tunnel().handlers.get("close")!(1006, "");
    await vi.advanceTimersByTimeAsync(799);
    expect(transport.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(transport.sockets).toHaveLength(2);

    randomSpy?.mockReturnValue(1);
    tunnel().handlers.get("close")!(1006, "");
    // Second consecutive attempt has base 2_000ms -> 2_400ms at Math.random() = 1.
    await vi.advanceTimersByTimeAsync(2_399);
    expect(transport.sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(transport.sockets).toHaveLength(3);

    // Displaced close jumps backoff to 30_000ms ceiling — jitter must stay capped at 30_000ms.
    tunnel().handlers.get("close")!(1000, Buffer.from("New tunnel connection"));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(transport.sockets).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(transport.sockets).toHaveLength(4);
  });
});

describe("401 session refresh recovery", () => {
  it("keeps an in-flight dial intact when a fresh token arrives and retries at once if it 401s", async () => {
    disconnectFromRelay();
    transport.sockets.length = 0;
    const signals: AbortSignal[] = [];
    let rejectFirstDial!: (err: Error) => void;
    transport.obtainHostTicket.mockImplementationOnce(
      (_session: unknown, _name: string, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signals.push(signal);
          rejectFirstDial = reject;
        })
    );
    reconcileRelay();
    await vi.waitFor(() => expect(signals).toHaveLength(1));

    transport.obtainHostTicket.mockImplementationOnce(async () => ({
      machineId: MACHINE,
      ticket: "ticket-after-mid-dial-refresh",
    }));
    transport.session = {
      cloudUrl: "https://cloud.test",
      sessionToken: "session-a-fresh",
      accountId: "user_a",
    };
    reconcileRelay();
    // Do not abort mid-dial (which could strand an in-flight first-time machine registration).
    expect(signals[0].aborted).toBe(false);

    rejectFirstDial(new CloudRequestError(401, "Invalid session token", "UNAUTHORIZED"));
    await vi.waitFor(() => expect(transport.sockets).toHaveLength(1));
    expect(tunnel().protocols).toEqual([RELAY_PROTOCOL, "ticket-after-mid-dial-refresh"]);
  });
  it("signals desktop main on 401 (rate-limited) and retries immediately when a fresh token arrives", async () => {
    const written: string[] = [];
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk: string | Uint8Array) => {
        written.push(String(chunk));
        return true;
      });
    try {
      // Simulate long backoff after repeated 401s with an expired token.
      transport.obtainHostTicket.mockRejectedValue(
        new CloudRequestError(401, "Invalid session token", "UNAUTHORIZED")
      );
      tunnel().handlers.get("close")!(1006, "");
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(written).toEqual(["DEUS_SESSION_REFRESH_NEEDED\n"]));

      // Next retry 2s later fails with same token — rate limit prevents spamming stdout.
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(() => expect(transport.obtainHostTicket).toHaveBeenCalledTimes(3));
      expect(written).toEqual(["DEUS_SESSION_REFRESH_NEEDED\n"]);

      // Desktop main refreshes the session and pushes the fresh token; reconcileRelay retries at once.
      transport.obtainHostTicket.mockImplementation(async () => ({
        machineId: MACHINE,
        ticket: "ticket-fresh",
      }));
      transport.session = {
        cloudUrl: "https://cloud.test",
        sessionToken: "session-a-refreshed",
        accountId: "user_a",
      };
      reconcileRelay();
      await vi.waitFor(() => expect(transport.sockets).toHaveLength(2));
      expect(tunnel().protocols).toEqual([RELAY_PROTOCOL, "ticket-fresh"]);
    } finally {
      writeSpy.mockRestore();
    }
  });
});

describe("edge auto-response host keepalive (hostPing)", () => {
  it("sends literal ping every 25s when relay confirms hostPing: true, stays alive on pong, and reconnects after 10s unanswered", async () => {
    disconnectFromRelay();
    transport.sockets.length = 0;
    reconcileRelay();
    await vi.waitFor(() => expect(transport.sockets).toHaveLength(1));
    tunnel().handlers.get("open")!();
    receive({ type: "registered", hostPing: true });

    // No ping before 25s.
    await vi.advanceTimersByTimeAsync(24_999);
    expect(tunnel().frames.filter((f) => f === RELAY_PING)).toHaveLength(0);

    // At 25s, host sends literal "ping" and survives when edge replies "pong".
    await vi.advanceTimersByTimeAsync(1);
    expect(tunnel().frames.filter((f) => f === RELAY_PING)).toHaveLength(1);
    tunnel().handlers.get("message")!(RELAY_PONG);

    // Passing the 10s pong window does not drop the tunnel because "pong" arrived.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(transport.sockets).toHaveLength(1);
    expect(getRelayStatus().connected).toBe(true);

    // Next ping at 50s goes unanswered — even if unrelated JSON traffic arrives, only RELAY_PONG clears it.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(tunnel().frames.filter((f) => f === RELAY_PING)).toHaveLength(2);
    receive({ type: "data", clientId: "unknown", payload: "{}" });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(getRelayStatus().connected).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(getRelayStatus().connected).toBe(false);
    expect(tunnel().terminate).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(transport.sockets).toHaveLength(2);
  });

  it("probes with literal ping on wake in hostPing mode and records structured diagnostics without secrets", async () => {
    disconnectFromRelay();
    transport.sockets.length = 0;
    _resetRelayLogForTest(null);
    reconcileRelay();
    await vi.waitFor(() => expect(transport.sockets).toHaveLength(1));
    tunnel().handlers.get("open")!();
    receive({ type: "registered", hostPing: true });

    expect(probeRelayTunnel()).toBe("probing");
    expect(tunnel().frames.at(-1)).toBe(RELAY_PING);
    expect(tunnel().ping).not.toHaveBeenCalled();

    tunnel().handlers.get("message")!(RELAY_PONG);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(getRelayStatus().connected).toBe(true);

    const events = getRecentRelayEvents();
    expect(events.map((e) => e.event)).toContain("tunnel.open");
    expect(events.map((e) => e.event)).toContain("tunnel.registered");
    expect(events.map((e) => e.event)).toContain("wake.probe");
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("ticket-for-user_a");
    expect(serialized).not.toContain("session-a");
  });

  it("records frame.large for frames over 1 MiB and frame.dropped over 32 MiB without payload contents", () => {
    _resetRelayLogForTest(null);
    receive({ type: "client_connected", clientId: "phone", deviceToken: "t", accountId: "user_a" });
    const { ws } = connectionOf("phone")!;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const secretPayload = "SENSITIVE_PAYLOAD_" + "x".repeat(1024 * 1024 + 512);
      expect(ws.send(secretPayload)).toBeUndefined();
      expect(() => ws.send("y".repeat(32 * 1024 * 1024))).toThrow(/Frame is too large/);
    } finally {
      warn.mockRestore();
    }

    const events = getRecentRelayEvents();
    const large = events.find((e) => e.event === "frame.large");
    const dropped = events.find((e) => e.event === "frame.dropped");
    expect(large).toMatchObject({ frameType: "data" });
    expect(large?.bytes).toBeGreaterThan(1024 * 1024);
    expect(dropped).toMatchObject({ frameType: "data" });
    expect(dropped?.bytes).toBeGreaterThan(32 * 1024 * 1024 - 4096);
    expect(JSON.stringify(events)).not.toContain("SENSITIVE_PAYLOAD_");
  });
});

describe("tunnel disconnect diagnostics (relay.jsonl)", () => {
  it("records tunnel.disconnected with reason signed_out before clearing machineId and clients, and writes to relay.jsonl", async () => {
    vi.useRealTimers();
    const dir = await mkdtemp(path.join(tmpdir(), "deus-relay-disconnect-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const logPath = path.join(dir, "logs", "relay.jsonl");
    _resetRelayLogForTest(logPath);

    receive({ type: "client_connected", clientId: "phone", deviceToken: "t", accountId: "user_a" });
    expect(getRelayStatus()).toMatchObject({ state: "connected", serverId: MACHINE });
    expect(relayClientCount()).toBe(1);

    transport.session = null;
    reconcileRelay();
    // Repeated reconcile while already signed out must not emit a duplicate disconnect event.
    reconcileRelay();
    await flushRelayLog();

    const disconnects = getRecentRelayEvents().filter((e) => e.event === "tunnel.disconnected");
    expect(disconnects).toHaveLength(1);
    expect(disconnects[0]).toMatchObject({
      event: "tunnel.disconnected",
      reason: "signed_out",
      state: "connected",
      machineId: MACHINE,
      clients: 1,
    });

    const { readFile } = await import("node:fs/promises");
    const lines = (await readFile(logPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const diskEvent = lines.find((line) => line.event === "tunnel.disconnected");
    expect(diskEvent).toMatchObject({
      event: "tunnel.disconnected",
      reason: "signed_out",
      machineId: MACHINE,
      clients: 1,
    });
    expect(JSON.stringify(lines)).not.toContain("session-a");
    expect(JSON.stringify(lines)).not.toContain("ticket-for-user_a");
  });

  it("records tunnel.disconnected with reason disabled and outgoing connected state when remote access is turned off", () => {
    _resetRelayLogForTest(null);
    receive({ type: "client_connected", clientId: "phone", deviceToken: "t", accountId: "user_a" });

    transport.remoteAccess = false;
    reconcileRelay();

    const disconnects = getRecentRelayEvents().filter((e) => e.event === "tunnel.disconnected");
    expect(disconnects).toHaveLength(1);
    expect(disconnects[0]).toMatchObject({
      event: "tunnel.disconnected",
      reason: "disabled",
      state: "connected",
      machineId: MACHINE,
      clients: 1,
    });
  });

  it("records tunnel.disconnected with reason account_changed when switching accounts, even if the incoming account's machine is removed", async () => {
    _resetRelayLogForTest(null);
    receive({ type: "client_connected", clientId: "phone", deviceToken: "t", accountId: "user_a" });

    transport.removed.add("user_b");
    transport.session = {
      cloudUrl: "https://cloud.test",
      sessionToken: "session-b",
      accountId: "user_b",
    };
    reconcileRelay();

    const disconnects = getRecentRelayEvents().filter((e) => e.event === "tunnel.disconnected");
    expect(disconnects).toHaveLength(1);
    expect(disconnects[0]).toMatchObject({
      event: "tunnel.disconnected",
      reason: "account_changed",
      state: "connected",
      machineId: MACHINE,
      clients: 1,
    });
    expect(getRelayStatus().state).toBe("removed");
  });

  it("records outgoing connecting state when disabling an unregistered tunnel", async () => {
    disconnectFromRelay();
    transport.sockets.length = 0;
    _resetRelayLogForTest(null);

    reconcileRelay();
    await vi.waitFor(() => expect(transport.sockets).toHaveLength(1));
    // Open without receiving "registered" -> still connecting.
    tunnel().handlers.get("open")!();

    transport.remoteAccess = false;
    reconcileRelay();

    const disconnects = getRecentRelayEvents().filter((e) => e.event === "tunnel.disconnected");
    expect(disconnects).toHaveLength(1);
    expect(disconnects[0]).toMatchObject({
      event: "tunnel.disconnected",
      reason: "disabled",
      state: "connecting",
      machineId: MACHINE,
    });
  });

  it("records tunnel.disconnected with reason disconnect once on disconnectFromRelay()", () => {
    _resetRelayLogForTest(null);
    disconnectFromRelay();
    disconnectFromRelay();

    const disconnects = getRecentRelayEvents().filter((e) => e.event === "tunnel.disconnected");
    expect(disconnects).toHaveLength(1);
    expect(disconnects[0]).toMatchObject({
      event: "tunnel.disconnected",
      reason: "disconnect",
      state: "connected",
      machineId: MACHINE,
    });
  });

  it("records tunnel.disconnected with reason removed when the machine is removed", async () => {
    _resetRelayLogForTest(null);
    transport.obtainHostTicket.mockImplementationOnce(async () => {
      transport.removed.add("user_a");
      throw new MachineRemovedError();
    });
    tunnel().handlers.get("close")!(1006, "");
    await vi.advanceTimersByTimeAsync(1_000);

    const events = getRecentRelayEvents();
    expect(events.map((e) => e.event)).toContain("machine.removed");
    const disconnect = events.find((e) => e.event === "tunnel.disconnected");
    expect(disconnect).toMatchObject({
      event: "tunnel.disconnected",
      reason: "removed",
      state: "connecting",
      machineId: MACHINE,
    });
  });
});
