import { vi } from "vitest";
import type { RelayDO } from "../src/relay-do";

// ---- Mock WebSocket ----

/** The account every helper's sockets are admitted for unless a test says otherwise. */
export const TEST_ACCOUNT = "user_owner";

export interface MockWebSocket {
  accept: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  serializeAttachment: (value: unknown) => void;
  deserializeAttachment: () => unknown;
  readyState: number;
  _tags: string[];
  _sentMessages: unknown[];
  _attachment: unknown;
}

/** Sockets the relay accepted carry their ticket's account, as the DO's admission records it. */
export function createMockWebSocket(
  tags: string[] = [],
  accountId: string | null = TEST_ACCOUNT
): MockWebSocket {
  const ws: MockWebSocket = {
    readyState: 1, // OPEN
    _tags: tags,
    _sentMessages: [],
    _attachment: accountId
      ? { accountId, role: tags.includes("tunnel") ? "host" : "client" }
      : null,
    accept: vi.fn(),
    send: vi.fn((data: string) => {
      ws._sentMessages.push(JSON.parse(data));
    }),
    close: vi.fn(() => {
      ws.readyState = 2; // CLOSING sockets remain in the hibernation API's inventory.
    }),
    serializeAttachment: (value: unknown) => {
      ws._attachment = structuredClone(value);
    },
    deserializeAttachment: () => ws._attachment,
  };
  return ws;
}

/** Parse all JSON messages sent via ws.send() */
export function getSentMessages(ws: MockWebSocket): unknown[] {
  return ws._sentMessages;
}

/** Get the last sent message */
export function getLastSent(ws: MockWebSocket): unknown {
  return ws._sentMessages[ws._sentMessages.length - 1];
}

// ---- Mock Durable Object Storage ----

export interface MockDOStorage {
  get: <T = unknown>(key: string) => Promise<T | undefined>;
  put: (key: string | Record<string, unknown>, value?: unknown) => Promise<void>;
  delete: (key: string | string[]) => Promise<boolean>;
  list: <T = unknown>(opts?: { prefix?: string; limit?: number }) => Promise<Map<string, T>>;
  setAlarm: ReturnType<typeof vi.fn>;
  getAlarm: () => Promise<number | null>;
  _data: Map<string, unknown>;
  _alarmTime: number | null;
}

export function createMockStorage(): MockDOStorage {
  const data = new Map<string, unknown>();

  const storage: MockDOStorage = {
    _data: data,
    _alarmTime: null,

    get: vi.fn(async <T>(key: string): Promise<T | undefined> => {
      return data.get(key) as T | undefined;
    }),

    // Both forms of the real API: put(key, value) and put({ key: value, ... }).
    put: vi.fn(async (key: string | Record<string, unknown>, value?: unknown): Promise<void> => {
      if (typeof key === "string") data.set(key, value);
      else for (const [entry, entryValue] of Object.entries(key)) data.set(entry, entryValue);
    }),

    delete: vi.fn(async (key: string | string[]): Promise<boolean> => {
      if (Array.isArray(key)) {
        if (key.length > 128) throw new Error("Durable Object delete accepts at most 128 keys");
        for (const k of key) data.delete(k);
        return true;
      }
      return data.delete(key);
    }),

    list: vi.fn(async <T>(opts?: { prefix?: string; limit?: number }): Promise<Map<string, T>> => {
      const result = new Map<string, T>();
      for (const [key, value] of data) {
        if (!opts?.prefix || key.startsWith(opts.prefix)) {
          result.set(key, value as T);
          if (result.size === opts?.limit) break;
        }
      }
      return result;
    }),

    setAlarm: vi.fn(async (time: number) => {
      storage._alarmTime = time;
    }),
    getAlarm: async () => storage._alarmTime,
  };

  return storage;
}

// ---- Mock Durable Object State (ctx) ----

export interface MockDOState {
  storage: MockDOStorage;
  getWebSockets: (tag: string) => MockWebSocket[];
  getTags: (ws: unknown) => string[];
  acceptWebSocket: (ws: unknown, tags: string[]) => void;
  setWebSocketAutoResponse: ReturnType<typeof vi.fn>;
  getWebSocketAutoResponseTimestamp: (ws: unknown) => Date | null;
  _websockets: Map<MockWebSocket, string[]>;
  _autoResponseTimestamps: Map<MockWebSocket, Date>;
}

export function createMockState(): MockDOState {
  const storage = createMockStorage();
  const websockets = new Map<MockWebSocket, string[]>();
  const autoResponseTimestamps = new Map<MockWebSocket, Date>();

  const state: MockDOState = {
    storage,
    _websockets: websockets,
    _autoResponseTimestamps: autoResponseTimestamps,

    getWebSockets: (tag: string): MockWebSocket[] => {
      const result: MockWebSocket[] = [];
      for (const [ws, tags] of websockets) {
        if (tags.includes(tag)) result.push(ws);
      }
      return result;
    },

    // In Cloudflare, getTags reads from the WebSocket object itself,
    // not the registry. Tags survive close/removal from the registry.
    getTags: (ws: unknown): string[] => {
      const mockWs = ws as MockWebSocket;
      return mockWs._tags || websockets.get(mockWs) || [];
    },

    acceptWebSocket: (ws: unknown, tags: string[]) => {
      const mockWs = ws as MockWebSocket;
      mockWs._tags = tags;
      websockets.set(mockWs, tags);
    },

    setWebSocketAutoResponse: vi.fn(),
    getWebSocketAutoResponseTimestamp: (ws: unknown) =>
      autoResponseTimestamps.get(ws as MockWebSocket) ?? null,
  };

  return state;
}

// ---- RelayDO Test Harness ----
// Instantiates RelayDO with mocked ctx, bypassing the Cloudflare runtime.

export async function createTestDO() {
  // Mock cloudflare:workers before importing RelayDO
  vi.doMock("cloudflare:workers", () => ({
    DurableObject: class {
      ctx: unknown;
      env: unknown;
      constructor(ctx: unknown, env: unknown) {
        this.ctx = ctx;
        this.env = env;
      }
    },
  }));

  const { RelayDO } = await import("../src/relay-do");
  const state = createMockState();
  const env = { RELAY: {}, ENVIRONMENT: "test" };
  const relay = new RelayDO(state as unknown as DurableObjectState, env);

  return { relay, state, storage: state.storage };
}

// ---- Helper: Register a server tunnel ----

export async function registerServer(
  relay: RelayDO,
  state: MockDOState,
  opts: { serverName?: string; accountId?: string; hostPing?: boolean } = {}
) {
  const { serverName = "Test Server", accountId = TEST_ACCOUNT, hostPing } = opts;
  // The host's admission pinned its account before any frame arrives.
  if (!state.storage._data.has("owner")) state.storage._data.set("owner", accountId);

  // Simulate tunnel WebSocket upgrade
  const tunnelWs = createMockWebSocket(["tunnel"], accountId);
  state._websockets.set(tunnelWs, ["tunnel"]);

  // Process register message
  await relay.webSocketMessage(
    tunnelWs,
    JSON.stringify({ type: "register", serverName, ...(hostPing ? { hostPing: true } : {}) })
  );

  return tunnelWs;
}

// ---- Helper: Connect and authenticate a client ----

export async function connectAndAuthClient(
  relay: RelayDO,
  state: MockDOState,
  opts: { clientId?: string; deviceToken?: string; accountId?: string } = {}
) {
  const {
    clientId = crypto.randomUUID(),
    deviceToken = "dev_tok_test",
    accountId = TEST_ACCOUNT,
  } = opts;

  // Simulate client WebSocket
  const clientWs = createMockWebSocket(["client", clientId], accountId);
  state._websockets.set(clientWs, ["client", clientId]);
  await state.storage.put(`pending:${clientId}`, Date.now() + 5000);

  // Send auth message
  await relay.webSocketMessage(
    clientWs,
    JSON.stringify({ type: "authenticate", token: deviceToken })
  );

  return { clientWs, clientId };
}
