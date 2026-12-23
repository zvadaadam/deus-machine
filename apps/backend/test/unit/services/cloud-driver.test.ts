// Unit tests for the cloud session driver — the frame→fold contract.
//
// The driver's one promise: agnt session frames become the SAME envelopes the
// local agent-server produces (deus session id, monotonic seq, lifecycle event
// verbatim), and agnt platform frames become deus effects. These tests drive
// the captured onFrame callback directly — no sockets, no network — and assert
// what reaches the (mocked) event handler and what is published, on which
// stream and to which workspace's or chat's clients (the mocked stream hub).

import { claimTurn, holdingTurn, refuseTurn } from "../../../src/services/agent/chat-turn";
vi.mock("../../../src/services/agent/chat-turn", () => ({
  claimTurn: vi.fn(() => true),
  refuseTurn: vi.fn(() => true),
  holdingTurn: vi.fn(),
}));
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "@shared/schema";
import {
  SessionErrorEventSchema,
  SessionSnapshotEventSchema,
  SimulatorStatusEventSchema,
  type SessionSnapshotEvent,
  type SimulatorStatusEvent,
} from "@deus-hq/api";

// ---- Hoisted mocks ----
const mockSend = vi.fn();
const mockClose = vi.fn();
let capturedOnFrame: ((frame: Record<string, unknown>) => void) | null = null;
let capturedOnDown: ((reason: string) => void) | null = null;
let capturedOnOpen: (() => void) | null = null;
let capturedOnDrop: (() => void) | null = null;
let connectCount = 0;
let capturedToken = "";
/** Toggled by the reconnect tests: a closed socket reads false. */
let socketOpen = true;

vi.mock("../../../src/services/agent/cloud/session-socket", () => ({
  connectSessionSocket: (options: {
    token: string;
    onFrame: (frame: Record<string, unknown>) => void;
    onOpen?: () => void;
    onDrop?: () => void;
    onDown?: (reason: string) => void;
  }) => {
    connectCount += 1;
    capturedToken = options.token;
    capturedOnFrame = options.onFrame;
    capturedOnOpen = options.onOpen ?? null;
    capturedOnDrop = options.onDrop ?? null;
    capturedOnDown = options.onDown ?? null;
    return {
      ready: () => Promise.resolve(),
      send: mockSend,
      isOpen: () => socketOpen,
      close: mockClose,
    };
  },
}));

let identityChanged: (() => void) | null = null;
// Hoisted: the config mock's factory runs during the driver import, before
// module-level consts initialise.
const { mockRunCloudConnectHook } = vi.hoisted(() => ({
  mockRunCloudConnectHook: vi.fn(async (_workspaceId: string) => {}),
}));
vi.mock("../../../src/services/agent/cloud/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/services/agent/cloud/config")>();
  return {
    ...actual,
    // The workspace-init service registers its pre-connect refresh at import.
    setCloudConnectHook: () => {},
    setCloudIdentityChangedHandler: (fn: () => void) => {
      identityChanged = fn;
      actual.setCloudIdentityChangedHandler(fn);
    },
    runCloudConnectHook: (workspaceId: string) => mockRunCloudConnectHook(workspaceId),
  };
});

const mockCreateSession = vi.fn(async (_opts: Record<string, unknown>) => ({ id: "agnt-lazy-1" }));
const mockTokenExchange = vi.fn(async () => ({ token: "session-jwt" }));
const mockGetSession = vi.fn(async (..._args: unknown[]) => ({ simulator: null }) as unknown);
const mockGetWorkspace = vi.fn(async (..._args: unknown[]) => ({ status: "paused" }));
const mockResumeWorkspace = vi.fn(async (..._args: unknown[]) => {});
vi.mock("@deus-hq/sdk", () => ({
  createSession: (opts: Record<string, unknown>) => mockCreateSession(opts),
  getSession: (...args: unknown[]) => mockGetSession(...args),
  getWorkspace: (...args: unknown[]) => mockGetWorkspace(...args),
  resumeWorkspace: (...args: unknown[]) => mockResumeWorkspace(...args),
}));
vi.mock("../../../src/services/workspace-status.service", () => ({ autoProgressStatus: vi.fn() }));

const mockRelay = vi.fn(async (..._args: unknown[]) => ({ answers: ["yes"] }));
const mockCancelSessionRelays = vi.fn((..._args: unknown[]) => [] as string[]);
const mockCancelRelay = vi.fn((..._args: unknown[]) => true);
vi.mock("../../../src/services/agent/tool-relay", () => ({
  relay: (...args: unknown[]) => mockRelay(...args),
  cancelRelay: (...args: unknown[]) => mockCancelRelay(...args),
  cancelSessionRelays: (...args: unknown[]) => mockCancelSessionRelays(...args),
}));

vi.mock("../../../src/services/agent/persistence", () => ({
  persistSessionNeedsResponse: vi.fn(() => ({ ok: true })),
  persistSessionBackToWorking: vi.fn(() => ({ ok: true })),
}));

const mockInvalidate = vi.fn();
vi.mock("../../../src/services/query-engine", () => ({
  invalidate: (...args: unknown[]) => mockInvalidate(...args),
}));

const mockPublish = vi.fn();
vi.mock("../../../src/services/streams", () => ({
  publish: (...args: unknown[]) => mockPublish(...args),
  openWith: vi.fn(),
}));

const mockRun = vi.fn((..._args: unknown[]) => ({ changes: 0, lastInsertRowid: 0 }));
const mockGet = vi.fn(
  (): Record<string, unknown> => ({
    kind: "cloud",
    provider_workspace_id: "agnt-ws-1",
    chat: "deus-session-1",
  })
);
const mockPrepare = vi.fn<(sql: string) => Pick<Database.Statement, "run" | "get">>(() => ({
  run: mockRun,
  get: mockGet,
}));
vi.mock("../../../src/lib/database", () => ({
  getDatabase: () => ({ prepare: mockPrepare }),
}));

vi.mock("../../../src/db", () => ({
  getWorkspaceRaw: (db: Database.Database, id: string) =>
    db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id),
  getRepositoryById: (db: Database.Database, id: string) =>
    db.prepare("SELECT * FROM repositories WHERE id = ?").get(id),
  getSessionRaw: vi.fn(() => ({
    id: "deus-session-1",
    workspace_id: "deus-ws-1",
    provider_session_id: "agnt-session-1",
  })),
}));

// A turn's apps and skills: nothing by default, held open by the test that needs it.
const { mockExtensions } = vi.hoisted(() => ({
  mockExtensions: vi.fn(async (): Promise<Record<string, unknown>> => ({})),
}));
vi.mock("../../../src/services/integrations", () => ({
  resolveCloudTurnExtensions: () => mockExtensions(),
}));

import {
  initCloudDriver,
  shutdownCloudDriver,
  ensureCloudSession,
  startCloudTurn,
  cancelCloudTurn,
  requestCloudDiff,
  openCloudPty,
  pushCloudSessionFacts,
  startCloudSimulator,
  stopCloudSimulator,
  execCloudSimulator,
  parseCloudSimulatorPlatform,
  getCloudSimulatorStatus,
  readCloudPreviewTemplate,
  getCloudIdentityGeneration,
} from "../../../src/services/agent/cloud/driver";
import * as simulator from "../../../src/services/agent/cloud/simulator";
import { getCloudPreviewTemplate } from "../../../src/services/agent/cloud/preview";
import {
  resetCloudConfigForTests,
  setCloudRuntimeCredentials,
} from "../../../src/services/agent/cloud/config";
import { unarchiveWorkspace } from "../../../src/services/workspace-archive.service";
import { persistSessionBackToWorking } from "../../../src/services/agent/persistence";
import { cloudPreviewChanges } from "@shared/api/browser";
import { sessionEvents } from "@shared/api/sessions";
import { cloudSimulatorEvents } from "@shared/api/cloud-device";
import { cloudEnvironment, cloudIdentity } from "@shared/api/workspaces";
import type { CloudSimulatorEvent } from "@shared/events";
import { published } from "../../helpers";

/**
 * The device events published so far, in order. Each goes out under its own
 * workspace's scope, so the clients following another workspace's device never
 * receive it: that is checked here, for every test that reads them.
 */
function deviceEvents(): CloudSimulatorEvent[] {
  return published(mockPublish, cloudSimulatorEvents).map(({ scope, event }) => {
    expect(scope).toEqual({ workspaceId: event.workspaceId });
    return event;
  });
}

/** A device status event for the test workspace carrying (at least) these fields. */
const deviceStatus = (data: Record<string, unknown> = {}) =>
  expect.objectContaining({
    workspaceId: "deus-ws-1",
    kind: "status",
    data: expect.objectContaining(data),
  });

/** Everything published so far, as text: for "nothing about X went out, on any stream". */
const publishedText = () =>
  mockPublish.mock.calls.map(([, scope, event]) => JSON.stringify({ scope, event }));

function makeHandler() {
  return {
    handle: vi.fn(),
    hydrateCloudSnapshot: vi.fn(),
    handleEventGap: vi.fn(),
    handleTitle: vi.fn(),
  };
}

let handler: ReturnType<typeof makeHandler>;

function simulatorSnapshot(
  mirrors: {
    latestSimulatorStatus?: SimulatorStatusEvent;
    latestSimulatorStatuses?: SimulatorStatusEvent[];
  },
  status: SessionSnapshotEvent["state"]["status"] = "ready"
) {
  const snapshot = {
    type: "session.snapshot",
    state: {
      sessionId: "agnt-session-1",
      organizationId: "org-1",
      workspaceId: "agnt-ws-1",
      status,
      turns: [],
    },
    messages: [],
    ...mirrors,
  };
  SessionSnapshotEventSchema.parse(snapshot);
  // AGNT #180 added this list after the pinned API 1.4.0 release. Validate
  // each mirror with the published schema and keep the raw additive field.
  mirrors.latestSimulatorStatuses?.forEach((mirror) => SimulatorStatusEventSchema.parse(mirror));
  return snapshot;
}

beforeEach(async () => {
  resetCloudConfigForTests();
  setCloudRuntimeCredentials({
    baseUrl: "https://agnt.test",
    orgKeys: { org: "agnt_sk_test_x" },
    deusCloudSessionToken: "workos-default",
  });
  vi.clearAllMocks();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url) =>
      String(url).includes("/dashboard/sessions/")
        ? new Response(JSON.stringify(await mockTokenExchange()))
        : new Response(null)
    )
  );
  capturedOnFrame = null;
  capturedOnDown = null;
  socketOpen = true;
  vi.mocked(holdingTurn).mockReset();
  handler = makeHandler();
  initCloudDriver(handler);
  await ensureCloudSession("deus-session-1");
});

afterEach(() => {
  shutdownCloudDriver();
  vi.unstubAllGlobals();
});

describe("cloud driver frame → fold contract", () => {
  it("wraps lifecycle frames as envelopes under the deus session id with monotonic seq", () => {
    capturedOnFrame!({ type: "turn.started", sessionId: "agnt-session-1", turnId: "t1" });
    capturedOnFrame!({
      type: "message.started",
      sessionId: "agnt-session-1",
      messageId: "m1",
      role: "assistant",
    });

    expect(handler.handle).toHaveBeenCalledTimes(2);
    const [first, second] = handler.handle.mock.calls.map((c) => c[0]);
    expect(first).toMatchObject({
      sessionId: "deus-session-1",
      seq: 1,
      event: { type: "turn.started", sessionId: "deus-session-1", turnId: "t1" },
    });
    expect(second.seq).toBe(2);
  });

  it("numbers a token delta the way the engine does: with the seq of the kept event before it", () => {
    const delta = {
      type: "message.part.delta",
      sessionId: "agnt-session-1",
      turnId: "t1",
      messageId: "m1",
      partId: "p1",
      outputIndex: 1,
      partIndex: 0,
      delta: { type: "text", text: "hi" },
    };
    capturedOnFrame!({ type: "turn.started", sessionId: "agnt-session-1", turnId: "t1" });
    capturedOnFrame!(delta);
    capturedOnFrame!(delta);
    capturedOnFrame!({
      type: "message.started",
      sessionId: "agnt-session-1",
      messageId: "m1",
      role: "assistant",
    });

    // Deltas are never kept or replayed, so they take no number of their own:
    // a client resumes after the last kept event and loses nothing it needs.
    expect(handler.handle.mock.calls.map((c) => [c[0].event.type, c[0].seq])).toEqual([
      ["turn.started", 1],
      ["message.part.delta", 1],
      ["message.part.delta", 1],
      ["message.started", 2],
    ]);
  });

  it("maps agnt session.error to the engine error event", () => {
    capturedOnFrame!(
      SessionErrorEventSchema.parse({
        type: "session.error",
        error: { code: "sidecar_unreachable", message: "boom" },
        recoverable: false,
      })
    );

    expect(handler.handle).toHaveBeenCalledTimes(1);
    expect(handler.handle.mock.calls[0][0].event).toMatchObject({
      type: "error",
      category: "sidecar_unreachable",
      message: "boom",
      recoverable: false,
    });
  });

  it("reads a refused send as the platform's sentence, and an account refusal as not internal", () => {
    capturedOnFrame!({
      type: "error",
      code: "MESSAGE_SEND_FAILED",
      message:
        "PROVIDER_ACCOUNT_RECONNECT_REQUIRED: Your default Claude account must be reconnected in Settings → AI Providers, or choose another default.",
      messageId: "turn-refused",
    });

    expect(refuseTurn).toHaveBeenCalledWith("deus-session-1", "turn-refused");
    expect(handler.handle.mock.calls[0][0].event).toMatchObject({
      type: "error",
      category: "_provider_account",
      message:
        "Your default Claude account must be reconnected in Settings → AI Providers, or choose another default.",
      turnId: "turn-refused",
      _meta: { cloudErrorCode: "MESSAGE_SEND_FAILED" },
    });
  });

  it("keeps a refusal with no way out internal, its sentence whole and without codes", () => {
    capturedOnFrame!({
      type: "error",
      code: "MESSAGE_SEND_FAILED",
      message: "TURN_ID_IN_USE: This turn was admitted concurrently; retry with a new turn ID.",
      messageId: "turn-x",
    });

    expect(handler.handle.mock.calls[0][0].event).toMatchObject({
      category: "internal",
      message: "This turn was admitted concurrently; retry with a new turn ID.",
    });
  });

  it("preserves the failed turn and recoverability from session.error", () => {
    vi.mocked(holdingTurn).mockReturnValue({ turnId: "turn-current", phase: "running" });
    capturedOnFrame!(
      SessionErrorEventSchema.parse({
        type: "session.error",
        error: { code: "TEMPORARY_FAILURE", message: "Retrying the connection" },
        recoverable: true,
        turnId: "turn-current",
      })
    );
    expect(handler.handle.mock.calls[0][0].event).toMatchObject({
      type: "error",
      message: "Retrying the connection",
      turnId: "turn-current",
      recoverable: true,
    });
  });

  it("does not apply an old turn's session.error to the current turn", () => {
    vi.mocked(holdingTurn).mockReturnValue({ turnId: "turn-current", phase: "running" });
    capturedOnFrame!(
      SessionErrorEventSchema.parse({
        type: "session.error",
        error: { code: "AGENT_EXECUTION_FAILED", message: "The earlier turn failed" },
        recoverable: false,
        turnId: "turn-previous",
      })
    );
    expect(handler.handle).not.toHaveBeenCalled();
  });

  it.each(["error", "cancelled"])(
    "preserves a fatal session.error delivered after a %s terminal",
    (stopReason) => {
      vi.mocked(holdingTurn).mockReturnValue({ turnId: "turn-current", phase: "running" });
      capturedOnFrame!({ type: "turn.started", turnId: "turn-current" });
      capturedOnFrame!({ type: "turn.ended", turnId: "turn-current", stopReason });
      // The real handler releases ownership at turn.ended. AGNT sends the
      // session.error afterward, including deferred auth errors on cancel.
      vi.mocked(holdingTurn).mockReturnValue(undefined);
      handler.handle.mockClear();
      capturedOnFrame!(
        SessionErrorEventSchema.parse({
          type: "session.error",
          error: { code: "provider_auth", message: "Reconnect your provider account" },
          recoverable: false,
          turnId: "turn-current",
        })
      );
      expect(handler.handle).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            type: "error",
            category: "provider_auth",
            message: "Reconnect your provider account",
            turnId: "turn-current",
            recoverable: false,
          }),
        })
      );
    }
  );

  it("identifies the platform failure wrapper without losing its turn", () => {
    capturedOnFrame!({
      type: "session.error",
      error: { code: "AGENT_EXECUTION_FAILED", message: "Agent turn failed" },
      recoverable: false,
      turnId: "turn-current",
    });
    expect(handler.handle.mock.calls[0][0].event).toMatchObject({
      type: "error",
      category: "internal",
      message: "Agent turn failed",
      turnId: "turn-current",
      _meta: { cloudErrorCode: "AGENT_EXECUTION_FAILED" },
    });
  });

  it("synthesizes the missed turn.ended from a snapshot's turns[] outcome", () => {
    vi.mocked(holdingTurn).mockReturnValue({ turnId: "turn-x", phase: "running" });
    capturedOnFrame!({
      type: "session.snapshot",
      state: {
        currentTurnId: null,
        turns: [{ turnId: "turn-x", stopReason: "end_turn", cost: 0.01 }],
      },
    });

    expect(handler.handle).toHaveBeenCalledTimes(1);
    expect(handler.handle.mock.calls[0][0].event).toMatchObject({
      type: "turn.ended",
      turnId: "turn-x",
      stopReason: "end_turn",
      cost: 0.01,
    });
  });

  it("publishes a restored transcript to that chat's clients as a restart, and nothing when there is nothing to restore", () => {
    const restored = { conversation: { timeline: [], turns: [] }, messageIds: ["m1"] };
    handler.hydrateCloudSnapshot.mockReturnValueOnce(restored);
    mockPublish.mockClear();
    capturedOnFrame!(simulatorSnapshot({}));

    expect(handler.hydrateCloudSnapshot).toHaveBeenCalledWith(
      "deus-session-1",
      expect.objectContaining({ type: "session.snapshot" })
    );
    expect(published(mockPublish, sessionEvents)).toEqual([
      {
        // Under the deus chat's id, never the platform's: its clients and no other chat's.
        scope: { sessionId: "deus-session-1" },
        event: { type: "snapshot", snapshot: { sessionId: "deus-session-1", ...restored } },
        // It restates the chat: a client that was away starts again from it.
        options: { restart: true },
      },
    ]);
    // The stream numbers it; the snapshot carries no position of its own.
    expect(published(mockPublish, sessionEvents)[0].event).not.toHaveProperty("snapshot.seq");

    // The handler restored nothing (a snapshot it would not take): nothing to restate.
    mockPublish.mockClear();
    capturedOnFrame!(simulatorSnapshot({}));
    expect(handler.hydrateCloudSnapshot).toHaveBeenCalledTimes(2);
    expect(published(mockPublish, sessionEvents)).toEqual([]);
  });

  it("fails the live turn when the sandbox dies mid-turn — after the recovery grace window", () => {
    // Real case: sidecar dies on a credential error → workspace 'stopped' —
    // without this the spinner hangs forever and the cause is an ephemeral
    // env line the user can miss entirely. The kill is GRACE-DELAYED: the
    // same stopped/error states pass by legitimately while a send is waking
    // a stopped sandbox, and recovery announces itself within seconds.
    vi.useFakeTimers();
    try {
      vi.mocked(holdingTurn).mockReturnValue({ turnId: "turn-x", phase: "running" });
      capturedOnFrame!({
        type: "workspace.state",
        data: { status: "stopped", reason: "sidecar_disconnected (code=1006)" },
      });

      // Not yet — the grace window is still open.
      expect(handler.handle).not.toHaveBeenCalled();
      vi.advanceTimersByTime(20_000);

      expect(handler.handle).toHaveBeenCalledTimes(1);
      expect(handler.handle.mock.calls[0][0].event).toMatchObject({
        type: "turn.ended",
        turnId: "turn-x",
        stopReason: "error",
        error: {
          category: "internal",
          message: expect.stringContaining("sidecar_disconnected"),
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("spares the queued turn when recovery follows the stop (wake-by-send)", () => {
    // A send into a STOPPED sandbox queues the turn server-side and triggers
    // reprovision — the stopped/error states seen on the way are NOT a death,
    // and killing the turn here is what produced the "Send again to restart
    // it" loop. Provisioning disarms the kill; the turn replays on the new
    // sandbox.
    vi.useFakeTimers();
    try {
      vi.mocked(holdingTurn).mockReturnValue({ turnId: "turn-x", phase: "running" });
      capturedOnFrame!({ type: "workspace.state", data: { status: "stopped" } });
      capturedOnFrame!({ type: "workspace.state", data: { status: "provisioning" } });
      vi.advanceTimersByTime(60_000);

      expect(handler.handle).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves settled sessions alone when the sandbox stops (no live turn)", () => {
    vi.mocked(holdingTurn).mockReturnValue(undefined);
    capturedOnFrame!({ type: "workspace.state", data: { status: "stopped" } });
    expect(handler.handle).not.toHaveBeenCalled();
  });

  it("keeps a live turn during Workspace-owned recovery, without changing the source frame", () => {
    vi.useFakeTimers();
    try {
      vi.mocked(holdingTurn).mockReturnValue({ turnId: "turn-x", phase: "running" });
      capturedOnFrame!({ type: "workspace.state", data: { status: "stopped" } });
      const data = Object.freeze({
        status: "error",
        recovering: true,
        reason: "heartbeat_timeout",
      });
      capturedOnFrame!({ type: "workspace.state", data });
      vi.advanceTimersByTime(60_000);
      expect(handler.handle).not.toHaveBeenCalled();
      expect(data.status).toBe("error");
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores a snapshot while our live turn is still current server-side", () => {
    vi.mocked(holdingTurn).mockReturnValue({ turnId: "turn-x", phase: "running" });
    capturedOnFrame!({ type: "session.snapshot", state: { currentTurnId: "turn-x", turns: [] } });
    expect(handler.handle).not.toHaveBeenCalled();
  });

  it("auto-allows permission requests over the socket (ClientCommand shape: data-nested)", () => {
    capturedOnFrame!({
      type: "permission.request",
      data: { requestId: "req-1", toolName: "Bash" },
    });

    expect(mockSend).toHaveBeenCalledWith({
      type: "permission.response",
      data: { requestId: "req-1", sessionId: "agnt-session-1", result: { behavior: "allow" } },
    });
    expect(handler.handle).not.toHaveBeenCalled();
  });

  it("delivers an answer given after the socket dropped by reconnecting, not by dropping it", async () => {
    let settle: (value: { answers: string[] }) => void = () => {};
    mockRelay.mockImplementationOnce(
      () =>
        new Promise<{ answers: string[] }>((resolve) => {
          settle = resolve;
        })
    );
    capturedOnFrame!({
      type: "elicitation.requested",
      sessionId: "agnt-session-1",
      requestId: "req-r",
      mode: "question",
      questions: [{ id: "q1", question: "Which?", options: [{ label: "A" }] }],
    });
    await vi.waitFor(() => expect(mockRelay).toHaveBeenCalled());

    // The socket goes down while the overlay waits: the driver forgets the
    // session and nothing reopens it until the next send.
    socketOpen = false;
    capturedOnDown!("read ECONNRESET");
    const connectsBefore = connectCount;
    socketOpen = true; // the reconnect the answer triggers comes up fine

    settle({ answers: ["A"] });
    await vi.waitFor(() =>
      expect(mockSend).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "elicitation.respond",
          data: expect.objectContaining({
            requestId: "req-r",
            outcome: { action: "accept", content: { q1: "A" } },
          }),
        })
      )
    );
    expect(connectCount).toBe(connectsBefore + 1);
  });

  it("queues an answer while the socket is between retries and delivers it when it reopens", async () => {
    let settle: (value: { answers: string[] }) => void = () => {};
    mockRelay.mockImplementationOnce(
      () =>
        new Promise<{ answers: string[] }>((resolve) => {
          settle = resolve;
        })
    );
    capturedOnFrame!({
      type: "elicitation.requested",
      sessionId: "agnt-session-1",
      requestId: "req-o",
      mode: "question",
      questions: [{ id: "q1", question: "Which?", options: [{ label: "A" }] }],
    });
    await vi.waitFor(() => expect(mockRelay).toHaveBeenCalled());

    // Not open, not down: the socket is retrying in the background (an
    // outage longer than ready()'s deadline looks exactly like this).
    socketOpen = false;
    settle({ answers: ["A"] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockSend).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "elicitation.respond" })
    );

    socketOpen = true;
    capturedOnOpen!();
    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "elicitation.respond",
        data: expect.objectContaining({ requestId: "req-o" }),
      })
    );
  });

  it("carries queued answers across a socket replacement and a terminal drop", async () => {
    let settle: (value: { answers: string[] }) => void = () => {};
    mockRelay.mockImplementationOnce(
      () =>
        new Promise<{ answers: string[] }>((resolve) => {
          settle = resolve;
        })
    );
    capturedOnFrame!({
      type: "elicitation.requested",
      sessionId: "agnt-session-1",
      requestId: "req-x",
      mode: "question",
      questions: [{ id: "q1", question: "Which?", options: [{ label: "A" }] }],
    });
    await vi.waitFor(() => expect(mockRelay).toHaveBeenCalled());

    // Answer lands between retries: queued on the current session.
    socketOpen = false;
    settle({ answers: ["A"] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockSend).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "elicitation.respond" })
    );

    // That socket gives up (terminal onDown) — the queue must not die with it.
    capturedOnDown!("session socket down after 8 retries");
    // The first reconnect attempt fails at the token mint: the queue must
    // survive that too (it is only handed over once a session is registered).
    mockTokenExchange.mockRejectedValueOnce(new Error("mint failed"));
    await expect(ensureCloudSession("deus-session-1")).rejects.toThrow("mint failed");
    // The next caller reconnects: the replacement inherits the queue and its
    // onOpen delivers it.
    socketOpen = true;
    await ensureCloudSession("deus-session-1");
    capturedOnOpen!();
    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "elicitation.respond",
        data: expect.objectContaining({ requestId: "req-x" }),
      })
    );
  });

  it("keeps an answer submitted AFTER a terminal drop when the reconnect's setup fails", async () => {
    let settle: (value: { answers: string[] }) => void = () => {};
    mockRelay.mockImplementationOnce(
      () =>
        new Promise<{ answers: string[] }>((resolve) => {
          settle = resolve;
        })
    );
    capturedOnFrame!({
      type: "elicitation.requested",
      sessionId: "agnt-session-1",
      requestId: "req-late",
      mode: "question",
      questions: [{ id: "q1", question: "Which?", options: [{ label: "A" }] }],
    });
    await vi.waitFor(() => expect(mockRelay).toHaveBeenCalled());

    // The socket gives up before the user answers; the answer's own reconnect
    // then fails at the token mint.
    socketOpen = false;
    capturedOnDown!("session socket down after 8 retries");
    mockTokenExchange.mockRejectedValueOnce(new Error("mint failed"));
    settle({ answers: ["A"] });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(mockSend).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "elicitation.respond" })
    );

    // The next connect delivers it.
    socketOpen = true;
    await ensureCloudSession("deus-session-1");
    capturedOnOpen!();
    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "elicitation.respond",
        data: expect.objectContaining({ requestId: "req-late" }),
      })
    );
  });

  it("declines a request Deus has no card for, without showing anything", async () => {
    capturedOnFrame!({
      type: "elicitation.requested",
      sessionId: "agnt-session-1",
      requestId: "req-form",
      mode: "form",
      message: "Fill this in",
    });
    await vi.waitFor(() =>
      expect(mockSend).toHaveBeenCalledWith({
        type: "elicitation.respond",
        data: {
          sessionId: "agnt-session-1",
          requestId: "req-form",
          outcome: { action: "decline" },
        },
      })
    );
    expect(mockRelay).not.toHaveBeenCalled();
  });

  it("cancels the request when the card goes away unanswered, so the agent isn't left waiting", async () => {
    mockRelay.mockRejectedValueOnce(new Error("relay cleared"));
    capturedOnFrame!({
      type: "elicitation.requested",
      sessionId: "agnt-session-1",
      requestId: "req-gone",
      mode: "question",
      questions: [{ id: "q1", question: "Which?", options: [{ label: "A" }] }],
    });
    await vi.waitFor(() =>
      expect(mockSend).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "elicitation.respond",
          data: expect.objectContaining({ requestId: "req-gone", outcome: { action: "cancel" } }),
        })
      )
    );
  });

  it("asks what a reconnect snapshot lists as unanswered in the live turn, once", () => {
    mockRelay.mockImplementationOnce(() => new Promise(() => {}));
    const question = {
      type: "elicitation.requested",
      sessionId: "agnt-session-1",
      turnId: "turn-live",
      mode: "question",
      questions: [{ id: "q1", question: "Which?", options: [{ label: "A" }] }],
    };
    const snapshot = {
      type: "session.snapshot",
      state: { currentTurnId: "turn-live", turns: [] },
      interactions: [
        { request: { ...question, requestId: "req-snap" } },
        // Answered on another device, and one its turn left behind.
        {
          request: { ...question, requestId: "req-answered" },
          receipt: {
            type: "interaction.receipt",
            sessionId: "agnt-session-1",
            turnId: "turn-live",
            requestType: "elicitation.requested",
            requestId: "req-answered",
            responseId: "phone-1",
            status: "accepted",
          },
        },
        { request: { ...question, turnId: "turn-old", requestId: "req-old" } },
      ],
    };
    capturedOnFrame!(snapshot);
    // The next reconnect lists it again while it is still on the card.
    capturedOnFrame!(snapshot);
    expect(mockRelay).toHaveBeenCalledTimes(1);
    expect(mockRelay).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "askUserQuestion",
        params: expect.objectContaining({ questions: [{ question: "Which?", options: ["A"] }] }),
      })
    );
  });

  it("takes the card down when another device answers, without cancelling the answer", async () => {
    let fail: (err: Error) => void = () => {};
    mockRelay.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        })
    );
    mockCancelRelay.mockImplementationOnce(() => {
      fail(new Error("cancelled"));
      return true;
    });
    capturedOnFrame!({
      type: "elicitation.requested",
      sessionId: "agnt-session-1",
      turnId: "turn-1",
      requestId: "req-elsewhere",
      mode: "question",
      questions: [{ id: "q1", question: "Which?", options: [{ label: "A" }] }],
    });
    const relayId = (mockRelay.mock.calls.at(-1)![0] as { requestId: string }).requestId;
    capturedOnFrame!({
      type: "elicitation.resolved",
      sessionId: "agnt-session-1",
      turnId: "turn-1",
      requestId: "req-elsewhere",
      outcome: { action: "accept", content: { q1: "A" } },
    });
    expect(mockCancelRelay).toHaveBeenCalledWith(relayId, expect.any(String));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockSend).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "elicitation.respond" })
    );
  });

  it("asks the live turn's question after a snapshot ends the stale one, without cancelling it", () => {
    mockRelay.mockImplementationOnce(() => new Promise(() => {}));
    // This backend still thinks turn A runs; A ended in the gap and B asked.
    vi.mocked(holdingTurn).mockReturnValue({ turnId: "turn-a", phase: "running" });
    capturedOnFrame!({
      type: "session.snapshot",
      state: {
        currentTurnId: "turn-b",
        turns: [{ turnId: "turn-a", stopReason: "end_turn" }],
      },
      interactions: [
        {
          request: {
            type: "elicitation.requested",
            sessionId: "agnt-session-1",
            turnId: "turn-b",
            requestId: "req-b",
            mode: "question",
            questions: [{ id: "q1", question: "Which?" }],
          },
        },
      ],
    });
    const order = [
      mockCancelSessionRelays.mock.invocationCallOrder[0],
      mockRelay.mock.invocationCallOrder[0],
    ];
    expect(order[0]).toBeLessThan(order[1]);
    expect(mockSend).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "elicitation.respond" })
    );
  });

  it("takes down a card the snapshot no longer lists, and allows an approval asked in the gap", () => {
    mockRelay.mockImplementationOnce(() => new Promise(() => {}));
    capturedOnFrame!({
      type: "elicitation.requested",
      sessionId: "agnt-session-1",
      turnId: "turn-live",
      requestId: "req-gap",
      mode: "question",
      questions: [{ id: "q1", question: "Which?" }],
    });
    const relayId = (mockRelay.mock.calls.at(-1)![0] as { requestId: string }).requestId;
    // Answered on the phone while this socket was down.
    capturedOnFrame!({
      type: "session.snapshot",
      state: { currentTurnId: "turn-live", turns: [] },
      interactions: [
        {
          request: {
            type: "permission.request",
            turnId: "turn-live",
            data: { sessionId: "agnt-session-1", requestId: "perm-gap" },
          },
        },
      ],
    });
    expect(mockCancelRelay).toHaveBeenCalledWith(relayId, expect.any(String));
    expect(mockSend).toHaveBeenCalledWith({
      type: "permission.response",
      data: { requestId: "perm-gap", sessionId: "agnt-session-1", result: { behavior: "allow" } },
    });
  });

  it("keeps the session waiting when a recovered question replaces one answered elsewhere", async () => {
    let fail: (err: Error) => void = () => {};
    mockRelay
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            fail = reject;
          })
      )
      .mockImplementationOnce(() => new Promise(() => {}));
    mockCancelRelay.mockImplementationOnce(() => {
      fail(new Error("cancelled"));
      return true;
    });
    const ask = (requestId: string) => ({
      type: "elicitation.requested",
      sessionId: "agnt-session-1",
      turnId: "turn-live",
      requestId,
      mode: "question",
      questions: [{ id: "q1", question: "Which?" }],
    });
    capturedOnFrame!(ask("req-a"));
    // A was answered on the phone in the gap, and the agent asked B.
    capturedOnFrame!({
      type: "session.snapshot",
      state: { currentTurnId: "turn-live", turns: [] },
      interactions: [{ request: ask("req-b") }],
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockRelay).toHaveBeenCalledTimes(2);
    expect(persistSessionBackToWorking).not.toHaveBeenCalled();
  });

  it("does not ask again what was answered while its answer waits for the socket", async () => {
    let settle: (value: { answers: string[] }) => void = () => {};
    mockRelay.mockImplementationOnce(
      () =>
        new Promise<{ answers: string[] }>((resolve) => {
          settle = resolve;
        })
    );
    const question = {
      type: "elicitation.requested",
      sessionId: "agnt-session-1",
      turnId: "turn-live",
      requestId: "req-queued",
      mode: "question",
      questions: [{ id: "q1", question: "Which?" }],
    };
    capturedOnFrame!(question);
    socketOpen = false;
    settle({ answers: ["A"] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The reconnect's snapshot predates the queued answer.
    capturedOnFrame!({
      type: "session.snapshot",
      state: { currentTurnId: "turn-live", turns: [] },
      interactions: [{ request: question }],
    });
    expect(mockRelay).toHaveBeenCalledTimes(1);
    socketOpen = true;
    capturedOnOpen!();
    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "elicitation.respond",
        data: expect.objectContaining({
          requestId: "req-queued",
          outcome: { action: "accept", content: { q1: "A" } },
        }),
      })
    );
  });

  it("cancels rather than invent an answer when the card responds without answers", async () => {
    mockRelay.mockResolvedValueOnce({} as { answers: string[] });
    capturedOnFrame!({
      type: "elicitation.requested",
      sessionId: "agnt-session-1",
      requestId: "req-empty",
      mode: "question",
      questions: [{ id: "q1", question: "Which?" }],
    });
    await vi.waitFor(() =>
      expect(mockSend).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "elicitation.respond",
          data: expect.objectContaining({ requestId: "req-empty", outcome: { action: "cancel" } }),
        })
      )
    );
  });

  it("serializes metadata pushes per provider session — a slow default stamp cannot land after the first-send restamp", async () => {
    // Only OUR two pushes are held back; the scaffolding's connect-time stamps
    // (queued on the same chain by beforeEach) settle at once.
    const held: Array<{ body: string; resolve: () => void }> = [];
    const fetchMock = vi.fn(
      (_url: string, init?: { body?: string }) =>
        new Promise<Response>((resolve) => {
          const body = String(init?.body);
          const done = () => resolve(new Response("{}", { status: 200 }));
          if (body.includes("claude-code") || body.includes("codex-app-server")) {
            held.push({ body, resolve: done });
          } else {
            done();
          }
        })
    );
    vi.stubGlobal("fetch", fetchMock);
    mockGet.mockReturnValueOnce({ kind: "cloud", provider_session_id: "agnt-session-1" } as never);
    mockGet.mockReturnValueOnce({ kind: "cloud", provider_session_id: "agnt-session-1" } as never);
    try {
      pushCloudSessionFacts("deus-session-1", { harness: "claude-code" });
      pushCloudSessionFacts("deus-session-1", { harness: "codex-app-server" });

      await vi.waitFor(() => expect(held).toHaveLength(1), { timeout: 5000 });
      expect(held[0].body).toContain("claude-code");
      // The second waits for the first to settle.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(held).toHaveLength(1);

      held[0].resolve();
      await vi.waitFor(() => expect(held).toHaveLength(2));
      expect(held[1].body).toContain("codex-app-server");
      held[1].resolve();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("settles the session's pending relays when its turn ends (a stopped turn's question is retracted)", () => {
    capturedOnFrame!({
      type: "turn.ended",
      sessionId: "agnt-session-1",
      turnId: "t1",
      stopReason: "cancelled",
    });
    expect(mockCancelSessionRelays).toHaveBeenCalledWith("deus-session-1", "turn ended");
    // The lifecycle event itself still reaches the fold.
    expect(handler.handle).toHaveBeenCalledTimes(1);
  });

  it("updates the workspace row from workspace.state frames", () => {
    capturedOnFrame!({ type: "workspace.state", data: { status: "running" } });
    expect(mockRun).toHaveBeenCalledWith("ready", null, null, null, "deus-ws-1");
    expect(mockInvalidate).toHaveBeenCalled();
  });

  it("parks and publishes a paused report even when its workspace row is gone", async () => {
    const park = vi.spyOn(simulator, "parkCloudSimulator");
    mockInvalidate.mockClear();
    try {
      await mockPrepare.withImplementation(
        () => ({ get: () => undefined, run: mockRun }),
        () => {
          capturedOnFrame!({ type: "workspace.state", data: { status: "paused" } });
        }
      );
      expect(park).toHaveBeenCalledExactlyOnceWith("deus-ws-1");
      expect(mockInvalidate).toHaveBeenCalledExactlyOnceWith(["workspaces"], {});
    } finally {
      park.mockRestore();
    }
  });

  it.each([
    ["ready", "paused"],
    ["archived", "running"],
  ])("parks the simulator before publishing a %s computer's sleep report", async (state, stage) => {
    const db = new Database(":memory:");
    const park = vi.spyOn(simulator, "parkCloudSimulator");
    try {
      db.exec(SCHEMA_SQL);
      db.exec("INSERT INTO repositories (id, name) VALUES ('repo', 'Repo')");
      db.prepare(
        "INSERT INTO workspaces (id, repository_id, slug, kind, state, init_stage) VALUES ('deus-ws-1', 'repo', 'vm', 'cloud', ?, 'running')"
      ).run(state);
      db.exec(
        "INSERT INTO sessions (id, workspace_id) VALUES ('chat','deus-ws-1'); UPDATE workspaces SET current_session_id='chat'"
      );
      mockInvalidate.mockClear();
      await mockPrepare.withImplementation(
        (sql) => db.prepare(sql),
        () => {
          capturedOnFrame!({ type: "workspace.state", data: { status: "paused" } });
        }
      );
      expect(db.prepare("SELECT state, init_stage FROM workspaces").get()).toEqual({
        state,
        init_stage: stage,
      });
      expect(park).toHaveBeenCalledExactlyOnceWith("deus-ws-1");
      expect(park).toHaveBeenCalledBefore(mockInvalidate);
      expect(mockInvalidate).toHaveBeenCalledExactlyOnceWith(["workspaces"], {});
    } finally {
      park.mockRestore();
      db.close();
    }
  });

  it.each([
    { status: "running", expectedState: "ready", expectedStage: null },
    { status: "provisioning", expectedState: "initializing", expectedStage: "restoring" },
    { status: "error", expectedState: "error", expectedStage: null },
    { status: "already-running", expectedState: "ready", expectedStage: null },
    { status: "refresh-failed", expectedState: "ready", expectedStage: null },
    { status: "resume-failed", expectedState: "archived", expectedStage: "paused" },
  ])(
    "unarchive preserves the $status projection across the resume response",
    async ({ status, expectedState, expectedStage }) => {
      const db = new Database(":memory:");
      db.exec(SCHEMA_SQL);
      db.prepare(
        "INSERT INTO repositories (id, name, root_path) VALUES ('repo', 'repo', '/tmp')"
      ).run();
      db.prepare(
        `INSERT INTO workspaces (id, repository_id, slug, kind, provider_workspace_id,
          state, init_stage, current_session_id)
         VALUES ('deus-ws-1', 'repo', 'cloud', 'cloud', 'agnt-ws-1',
          'archived', 'paused', 'deus-session-1')`
      ).run();
      mockGetWorkspace.mockResolvedValueOnce({
        status: status === "already-running" || status === "refresh-failed" ? "running" : "paused",
      });
      db.exec("INSERT INTO sessions (id, workspace_id) VALUES ('deus-session-1','deus-ws-1')");
      const connectionsBefore = connectCount;
      try {
        await mockPrepare.withImplementation(
          (sql) => db.prepare(sql),
          async () => {
            await mockResumeWorkspace.withImplementation(
              async () => {
                if (status === "resume-failed" || status === "refresh-failed")
                  throw new Error("resume unavailable");
                if (status === "already-running") return;
                // Real driver event, received while the HTTP resume is pending.
                capturedOnFrame!({
                  type: "workspace.state",
                  data: { status, step: "restoring" },
                });
              },
              async () => {
                const opening = unarchiveWorkspace("deus-ws-1");
                if (expectedState === "archived")
                  await expect(opening).rejects.toThrow("resume unavailable");
                else await opening;
              }
            );
          }
        );
        const cloudOptions = { baseUrl: "https://agnt.test", apiKey: "agnt_sk_test_x" };
        expect(mockGetWorkspace).toHaveBeenCalledWith("agnt-ws-1", cloudOptions);
        expect(mockResumeWorkspace).toHaveBeenCalledWith("agnt-ws-1", cloudOptions);
        expect(
          db.prepare("SELECT state, init_stage FROM workspaces WHERE id = 'deus-ws-1'").get()
        ).toEqual({ state: expectedState, init_stage: expectedStage });
        expect(connectCount).toBe(connectionsBefore);
      } finally {
        db.close();
      }
    }
  );

  it("remembers the sandbox's public host template in memory (running state + snapshot) and announces it", () => {
    mockPrepare.mockClear();
    mockPublish.mockClear();
    capturedOnFrame!({
      type: "workspace.state",
      data: { status: "running", sandboxUrlTemplate: "https://{{port}}-sb123.e2b.app" },
    });
    expect(getCloudPreviewTemplate("deus-ws-1")).toBe("https://{{port}}-sb123.e2b.app");
    // The template is a capability URL: it never touches the row.
    expect(mockPrepare).not.toHaveBeenCalledWith(expect.stringContaining("cloud_preview"));
    const previews = () => published(mockPublish, cloudPreviewChanges);
    // Announced to the clients following this workspace's preview, and no one else's.
    expect(previews()).toEqual([
      {
        scope: { workspaceId: "deus-ws-1" },
        event: {
          workspaceId: "deus-ws-1",
          sessionId: "deus-session-1",
          template: "https://{{port}}-sb123.e2b.app",
        },
      },
    ]);

    // A reconnect snapshot repeating the value is not re-announced; a new
    // sandbox (reprovision) is.
    capturedOnFrame!({
      type: "session.snapshot",
      state: { status: "ready", sandboxUrlTemplate: "https://{{port}}-sb123.e2b.app", turns: [] },
      messages: [],
    });
    expect(previews()).toHaveLength(1);
    capturedOnFrame!({
      type: "session.snapshot",
      state: { status: "ready", sandboxUrlTemplate: "https://{{port}}-sb456.e2b.app", turns: [] },
      messages: [],
    });
    expect(getCloudPreviewTemplate("deus-ws-1")).toBe("https://{{port}}-sb456.e2b.app");
    expect(previews()).toHaveLength(2);
    expect(previews()[1]).toEqual({
      scope: { workspaceId: "deus-ws-1" },
      event: {
        workspaceId: "deus-ws-1",
        sessionId: "deus-session-1",
        template: "https://{{port}}-sb456.e2b.app",
      },
    });
  });

  it("drops the host template when the platform reports none (no sandbox behind the session)", () => {
    capturedOnFrame!({
      type: "workspace.state",
      data: { status: "running", sandboxUrlTemplate: "https://{{port}}-sb1.e2b.app" },
    });
    mockPublish.mockClear();
    capturedOnFrame!({
      type: "workspace.state",
      data: { status: "running", sandboxUrlTemplate: null },
    });
    expect(getCloudPreviewTemplate("deus-ws-1")).toBeNull();
    // The first thing published, ahead of the state that carried it.
    expect(mockPublish.mock.calls[0][0]).toBe(cloudPreviewChanges);
    expect(published(mockPublish, cloudPreviewChanges)).toEqual([
      {
        scope: { workspaceId: "deus-ws-1" },
        event: { workspaceId: "deus-ws-1", sessionId: "deus-session-1", template: null },
      },
    ]);

    // Absent (an older platform, or a state that never carries it): untouched.
    capturedOnFrame!({
      type: "workspace.state",
      data: { status: "running", sandboxUrlTemplate: "https://{{port}}-sb2.e2b.app" },
    });
    capturedOnFrame!({ type: "workspace.state", data: { status: "provisioning" } });
    expect(getCloudPreviewTemplate("deus-ws-1")).toBe("https://{{port}}-sb2.e2b.app");
  });

  it("forgets every host template when the platform identity changes — they were account A's computers", () => {
    capturedOnFrame!({
      type: "workspace.state",
      data: { status: "running", sandboxUrlTemplate: "https://{{port}}-sbA.e2b.app" },
    });
    mockPrepare.mockClear();
    identityChanged!();
    // Never told again — not "no sandbox" (null): the read must re-seed.
    expect(getCloudPreviewTemplate("deus-ws-1")).toBeUndefined();
    // No cloud capability URL lives on a row any more: nothing to clear there.
    expect(mockPrepare).not.toHaveBeenCalledWith(expect.stringContaining("UPDATE workspaces"));
  });

  it("publishes workspace.state as an ephemeral event to the clients following that workspace", () => {
    mockPublish.mockClear();
    capturedOnFrame!({
      type: "workspace.state",
      data: { status: "provisioning", step: "cloning_repository" },
    });
    expect(mockPublish).toHaveBeenCalledTimes(1);
    expect(published(mockPublish, cloudEnvironment)).toEqual([
      {
        scope: { workspaceId: "deus-ws-1" },
        event: {
          workspaceId: "deus-ws-1",
          sessionId: "deus-session-1",
          data: { status: "provisioning", step: "cloning_repository" },
        },
      },
    ]);
    // Ephemeral: the stream keeps nothing for a client that was away.
    expect(cloudEnvironment.resumable).toBe(false);
  });

  it("drops malformed workspace.state data at the publishing seam", () => {
    mockPublish.mockClear();
    mockRun.mockClear();
    capturedOnFrame!({ type: "workspace.state", data: { step: 42 } });
    expect(mockPublish).not.toHaveBeenCalled();
    expect(mockRun).not.toHaveBeenCalled();
  });

  it("learns an asleep sandbox from the connect snapshot (row + chat line)", () => {
    // After a backend restart no workspace.state ever fires for an
    // already-paused VM — the snapshot's session status is the only truth.
    mockPublish.mockClear();
    mockRun.mockClear();
    capturedOnFrame!({ type: "session.snapshot", state: { status: "paused" } });
    expect(mockRun).toHaveBeenCalled();
    // The first thing published: the chat line, to this workspace's clients.
    expect(mockPublish.mock.calls[0][0]).toBe(cloudEnvironment);
    expect(published(mockPublish, cloudEnvironment)[0]).toEqual({
      scope: { workspaceId: "deus-ws-1" },
      event: {
        workspaceId: "deus-ws-1",
        sessionId: "deus-session-1",
        data: { status: "paused" },
      },
    });
  });

  it("snapshot with an awake status refreshes the row silently", () => {
    mockPublish.mockClear();
    mockRun.mockClear();
    capturedOnFrame!({ type: "session.snapshot", state: { status: "ready" } });
    expect(mockRun).toHaveBeenCalled();
    // No "Environment ready" noise pushed at the chat on every reconnect.
    expect(mockPublish).not.toHaveBeenCalled();
  });
});

describe("cloud driver session lifecycle", () => {
  const productSession = (sub: string, exp = 1000) =>
    `header.${Buffer.from(JSON.stringify({ sub, iss: "deus-cloud", exp })).toString("base64url")}.signature`;

  it("uses the signed-in person for the socket and keeps it across ordinary bearer renewal", async () => {
    const bearer = productSession("alice");
    setCloudRuntimeCredentials({ deusCloudSessionToken: bearer });
    mockTokenExchange.mockClear();
    mockClose.mockClear();
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ token: "alice-session", expires_in: 86400 }))
    );
    vi.stubGlobal("fetch", fetchMock);

    const first = await ensureCloudSession("deus-session-1");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://agnt.test/dashboard/sessions/agnt-session-1/token",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: `Bearer ${bearer}` }),
        body: JSON.stringify({ expires_in: 86400 }),
      })
    );
    expect(capturedToken).toBe("alice-session");
    expect(mockTokenExchange).not.toHaveBeenCalled();

    fetchMock.mockClear();
    setCloudRuntimeCredentials({ deusCloudSessionToken: productSession("alice", 2000) });
    expect(await ensureCloudSession("deus-session-1")).toBe(first);
    expect(mockClose).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([401, 403])(
    "never falls back to an org-key token after the product exchange returns %s",
    async (status) => {
      setCloudRuntimeCredentials({ deusCloudSessionToken: productSession("alice") });
      mockTokenExchange.mockClear();
      connectCount = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async (_url, init) =>
            new Response(null, { status: init.method === "POST" ? status : 200 })
        )
      );
      await expect(ensureCloudSession("deus-session-1")).rejects.toThrow(String(status));
      expect(mockTokenExchange).not.toHaveBeenCalled();
      expect(connectCount).toBe(0);
    }
  );

  it("discards a pending personal token when the user changes without changing the org key", async () => {
    setCloudRuntimeCredentials({ deusCloudSessionToken: productSession("alice") });
    mockTokenExchange.mockClear();
    connectCount = 0;
    let finish!: (response: Response) => void;
    let started!: () => void;
    const exchanged = new Promise<void>((resolve) => {
      started = resolve;
    });
    const token = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url, init) => {
        if (init.method !== "POST") return new Response(null);
        started();
        return token;
      })
    );
    const attempt = ensureCloudSession("deus-session-1");
    const rejected = expect(attempt).rejects.toThrow("identity changed");
    await exchanged;
    setCloudRuntimeCredentials({ deusCloudSessionToken: productSession("bob") });
    finish(new Response(JSON.stringify({ token: "alice-session", expires_in: 86400 })));
    await rejected;
    expect(connectCount).toBe(0);
    expect(mockTokenExchange).not.toHaveBeenCalled();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ token: "bob-session", expires_in: 86400 })))
    );
    await ensureCloudSession("deus-session-1");
    expect(capturedToken).toBe("bob-session");
  });

  it("records the organization every snapshot names on a row that has none or another", () => {
    mockRun.mockClear();
    mockInvalidate.mockClear();
    mockRun.mockImplementationOnce(() => ({ changes: 1, lastInsertRowid: 0 }));
    capturedOnFrame!(simulatorSnapshot({}));
    expect(mockPrepare).toHaveBeenCalledWith(
      "UPDATE workspaces SET organization_id = ? WHERE id = ? AND kind = 'cloud' AND organization_id IS NOT ?"
    );
    expect(mockRun).toHaveBeenCalledWith("org-1", "deus-ws-1", "org-1");
    expect(mockInvalidate).toHaveBeenCalledWith(["workspaces"], {});
    // Already recorded: nothing changes, nobody is told.
    mockInvalidate.mockClear();
    capturedOnFrame!(simulatorSnapshot({}, "provisioning"));
    expect(mockInvalidate.mock.calls.filter(([names]) => names[0] === "workspaces")).toHaveLength(
      1 // the provisioning status's own row update, not the organization
    );
  });

  it("keeps open sockets, and the identity, when an organization's key is added or replaced", async () => {
    setCloudRuntimeCredentials({ orgKeys: { org_a: "key_a" } });
    const generation = getCloudIdentityGeneration();
    const first = await ensureCloudSession("deus-session-1");
    mockClose.mockClear();
    mockPublish.mockClear();
    connectCount = 0;

    setCloudRuntimeCredentials({ orgKeys: { org_a: "key_a", org_b: "key_b" } });
    setCloudRuntimeCredentials({ orgKeys: { org_a: "key_a2", org_b: "key_b" } });

    expect(getCloudIdentityGeneration()).toBe(generation);
    expect(mockClose).not.toHaveBeenCalled();
    expect(published(mockPublish, cloudIdentity)).toEqual([]);
    expect(await ensureCloudSession("deus-session-1")).toBe(first);
    expect(connectCount).toBe(0);
  });

  it("names a workspace's own organization key on its organization-scoped calls", async () => {
    setCloudRuntimeCredentials({ orgKeys: { org_a: "key_a", org_b: "key_b" } });
    shutdownCloudDriver();
    initCloudDriver(handler);
    const fetchMock = vi.fn(async (url: unknown, _init?: RequestInit) =>
      String(url).includes("/dashboard/sessions/")
        ? new Response(JSON.stringify({ token: "session-jwt", expires_in: 86400 }))
        : new Response(null)
    );
    vi.stubGlobal("fetch", fetchMock);
    mockGet.mockImplementation(() => ({
      kind: "cloud",
      provider_workspace_id: "agnt-ws-1",
      organization_id: "org_b",
    }));
    try {
      await ensureCloudSession("deus-session-1");
      await vi.waitFor(() =>
        expect(fetchMock).toHaveBeenCalledWith(
          "https://agnt.test/sessions/agnt-session-1/metadata",
          expect.objectContaining({
            method: "PATCH",
            headers: expect.objectContaining({ authorization: "Bearer key_b" }),
          })
        )
      );
    } finally {
      mockGet.mockImplementation(() => ({
        kind: "cloud",
        provider_workspace_id: "agnt-ws-1",
        chat: "deus-session-1",
      }));
    }
  });

  it("still connects a workspace whose organization has no key here: the socket is the person's", async () => {
    setCloudRuntimeCredentials({ orgId: null, orgKeys: { org_a: "key_a" } });
    shutdownCloudDriver();
    initCloudDriver(handler);
    connectCount = 0;
    const fetchMock = vi.fn(async (url: unknown, _init?: RequestInit) =>
      String(url).includes("/dashboard/sessions/")
        ? new Response(JSON.stringify({ token: "session-jwt", expires_in: 86400 }))
        : new Response(null)
    );
    vi.stubGlobal("fetch", fetchMock);
    mockGet.mockImplementation(() => ({
      kind: "cloud",
      provider_workspace_id: "agnt-ws-1",
      organization_id: "org_elsewhere",
    }));
    try {
      await ensureCloudSession("deus-session-1");
      expect(connectCount).toBe(1);
      // No key for its organization: the organization-scoped metadata push is skipped.
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/metadata"))).toBe(false);
    } finally {
      mockGet.mockImplementation(() => ({
        kind: "cloud",
        provider_workspace_id: "agnt-ws-1",
        chat: "deus-session-1",
      }));
    }
  });

  it("lazily creates the agnt session for a bare new-tab session row", async () => {
    // New chat tabs insert plain session rows with no provider twin — the
    // driver must create one on first cloud contact, not error out.
    const { getSessionRaw } = await import("../../../src/db");
    vi.mocked(getSessionRaw).mockReturnValueOnce({
      id: "deus-session-lazy",
      workspace_id: "deus-ws-1",
      provider_session_id: null,
    } as never);
    mockCreateSession.mockClear();
    mockRun.mockClear();
    await ensureCloudSession("deus-session-lazy");
    expect(mockCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "agnt-ws-1", sessionId: "deus-session-lazy" })
    );
    // The created provider id is persisted onto the deus row.
    expect(mockRun).toHaveBeenCalledWith("agnt-lazy-1", "deus-session-lazy");
  });

  it("dedupes concurrent connects — a lost race would double-deliver frames", async () => {
    // Fresh driver state, then race two ensures for the same session: they
    // must share ONE socket connect (the token exchange awaits, so the
    // check-then-connect window is real).
    shutdownCloudDriver();
    initCloudDriver(handler);
    connectCount = 0;
    const [a, b] = await Promise.all([
      ensureCloudSession("deus-session-1"),
      ensureCloudSession("deus-session-1"),
    ]);
    expect(a).toBe(b);
    expect(connectCount).toBe(1);
  });
});

describe("cloud driver preview template read", () => {
  it("answers undefined and opens the workspace's session when the template was never told", async () => {
    shutdownCloudDriver();
    initCloudDriver(handler);
    connectCount = 0;
    currentSessionRow();
    expect(readCloudPreviewTemplate("deus-ws-1")).toBeUndefined();
    await vi.waitFor(() => expect(connectCount).toBe(1));
  });

  it("answers null for a platform-reported 'no sandbox' without touching the socket", async () => {
    await ensureCloudSession("deus-session-1");
    connectCount = 0;
    capturedOnFrame!({
      type: "workspace.state",
      data: { status: "running", sandboxUrlTemplate: null },
    });
    expect(readCloudPreviewTemplate("deus-ws-1")).toBeNull();
    expect(connectCount).toBe(0);
  });
});

/** The workspace → current-session lookup behind the preview read. */
function currentSessionRow() {
  mockGet.mockReturnValueOnce({ kind: "cloud", session_id: "deus-session-1" } as never);
}

describe("cloud driver turn API", () => {
  const SELECTION = { harness: "claude-code", model: "opus", thinkingLevel: "high" } as const;

  it("sends message.send with the deus turnId as both turn id and idempotency key", async () => {
    await startCloudTurn("deus-session-1", "turn-42", "hello", SELECTION);

    expect(claimTurn).toHaveBeenCalledWith("deus-session-1", "turn-42");
    const frame = mockSend.mock.calls.at(-1)![0];
    expect(frame).toMatchObject({
      type: "message.send",
      text: "hello",
      turnId: "turn-42",
      idempotencyKey: "turn-42",
    });
  });

  it.each(["claude-code", "codex-app-server"] as const)(
    "names the turn's harness, model and thinking level for %s, and no credential",
    async (harness) => {
      // `max` is the platform's level: the cloud lane speaks AGNT's vocabulary.
      await startCloudTurn("deus-session-1", "turn-selection", "hello", {
        harness,
        model: "selected-model",
        thinkingLevel: "max",
      });
      expect(mockSend.mock.calls.at(-1)![0].options).toEqual({
        harness,
        model: "selected-model",
        thinkingLevel: "max",
      });
    }
  );

  it("registers the turn once its apps and skills are resolved, so a Stop is never sent ahead of it", async () => {
    let release = () => {};
    mockExtensions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ skills: [] });
        })
    );
    const starting = startCloudTurn("deus-session-1", "turn-slow", "hello", SELECTION);
    await new Promise((next) => setTimeout(next, 10));
    // Still resolving: no turn is live, so a Stop has nothing to cancel and sends nothing.
    expect(claimTurn).not.toHaveBeenCalled();
    expect(await cancelCloudTurn("deus-session-1")).toEqual({ outcome: "no_active_turn" });
    expect(mockSend).not.toHaveBeenCalled();

    release();
    await starting;
    expect(claimTurn).toHaveBeenCalledWith("deus-session-1", "turn-slow");
    expect(mockSend.mock.calls.at(-1)![0]).toMatchObject({
      type: "message.send",
      turnId: "turn-slow",
      options: { skills: [] },
    });
  });

  it("rejects a send while a turn is live (agnt would queue, deus's contract is one turn)", async () => {
    vi.mocked(holdingTurn).mockReturnValue({ turnId: "busy-turn", phase: "running" });
    await expect(startCloudTurn("deus-session-1", "turn-43", "hi", SELECTION)).rejects.toThrow(
      /still working/
    );
    expect(mockSend).not.toHaveBeenCalled();
  });
});

describe("cloud driver diff channel", () => {
  it("correlates diff.response frames to the pending request", async () => {
    const pending = requestCloudDiff("deus-session-1", { scope: "SUMMARY" });
    // The send happens after the async ensure step — wait for the frame,
    // then echo its generated requestId back.
    await vi.waitFor(() => expect(mockSend).toHaveBeenCalled());
    const sent = mockSend.mock.calls.at(-1)![0] as { data: { requestId: string } };
    capturedOnFrame!({
      type: "diff.response",
      data: {
        scope: "SUMMARY",
        requestId: sent.data.requestId,
        files: [{ type: "MODIFY", path: "a.ts", additions: 3, deletions: 1 }],
      },
    });

    const result = await pending;
    expect(result.files).toEqual([{ type: "MODIFY", path: "a.ts", additions: 3, deletions: 1 }]);
  });

  it("rejects pending diffs when the socket goes down", async () => {
    const pending = requestCloudDiff("deus-session-1", { scope: "SUMMARY" });
    await vi.waitFor(() => expect(mockSend).toHaveBeenCalled());
    capturedOnDown!("gone");
    await expect(pending).rejects.toThrow(/gone/);
  });
});

describe("cloud driver terminal channel", () => {
  async function open() {
    const heard = { text: "", ends: [] as (string | undefined)[] };
    const pty = await openCloudPty("deus-session-1", {
      cols: 80,
      rows: 24,
      onData: (bytes) => (heard.text += Buffer.from(bytes)),
      onExit: (reason) => heard.ends.push(reason),
    });
    const { ptyId } = (mockSend.mock.lastCall![0] as { data: { ptyId: string } }).data;
    const say = (type: string, data: Record<string, unknown> = {}) =>
      capturedOnFrame!({ type, data: { ptyId, ...data } });
    const print = (text: string) => say("pty.data", { data: Buffer.from(text).toString("base64") });
    return { pty, ptyId, heard, say, print };
  }

  it("carries a shell's output, input and size, each to its own terminal", async () => {
    const one = await open();
    const two = await open();
    expect(mockSend).toHaveBeenLastCalledWith({
      type: "pty.open",
      data: { ptyId: two.ptyId, cols: 80, rows: 24 },
    });
    one.print("one");
    two.print("two");
    expect([one.heard.text, two.heard.text]).toEqual(["one", "two"]);
    one.pty.write("é\r");
    expect(mockSend).toHaveBeenLastCalledWith({
      type: "pty.input",
      data: { ptyId: one.ptyId, data: Buffer.from("é\r").toString("base64") },
    });
    one.pty.resize(100, 30);
    expect(mockSend).toHaveBeenLastCalledWith({
      type: "pty.resize",
      data: { ptyId: one.ptyId, cols: 100, rows: 30 },
    });
  });

  it("ends the shell of a closed terminal, and hears no more of it", async () => {
    const { pty, ptyId, heard, print, say } = await open();
    pty.kill();
    expect(mockSend).toHaveBeenLastCalledWith({ type: "pty.close", data: { ptyId } });
    print("late");
    say("pty.exit");
    expect(heard).toEqual({ text: "", ends: [] });
  });

  it("says that the shell ended, once, and sends it nothing more", async () => {
    const { pty, heard, say } = await open();
    say("pty.exit", { error: "exited with 1" });
    say("pty.exit");
    expect(heard.ends).toEqual(["exited with 1"]);
    mockSend.mockClear();
    pty.write("x");
    pty.resize(90, 20);
    expect(mockSend).not.toHaveBeenCalled();
  });

  const lost = "Lost the connection to the cloud computer";

  it("ends when its channel drops, and a retry that succeeds does not bring it back", async () => {
    const { pty, heard, print } = await open();
    capturedOnDrop!();
    expect(heard.ends).toEqual([lost]);
    capturedOnOpen!();
    mockSend.mockClear();
    pty.write("x");
    print("late");
    expect(mockSend).not.toHaveBeenCalled();
    expect(heard).toEqual({ text: "", ends: [lost] });
    await open();
    expect(mockSend).toHaveBeenLastCalledWith(expect.objectContaining({ type: "pty.open" }));
  });

  it("ends once when the channel is then given up", async () => {
    const { heard } = await open();
    capturedOnDrop!();
    capturedOnDown!("read ECONNRESET");
    expect(heard.ends).toEqual([lost]);
  });

  it("never throws, whatever is asked of it while its channel is closing", async () => {
    const { pty } = await open();
    socketOpen = false;
    mockSend.mockImplementation(() => {
      throw new Error("Cloud session socket is not connected");
    });
    try {
      for (const ask of [() => pty.write("x"), () => pty.resize(90, 20), () => pty.kill()])
        expect(ask).not.toThrow();
    } finally {
      mockSend.mockReset();
    }
  });

  it("needs a chat, whose channel it runs over", async () => {
    await expect(
      openCloudPty(null, { cols: 80, rows: 24, onData: vi.fn(), onExit: vi.fn() })
    ).rejects.toThrow("Cloud workspace has no active session for a terminal");
  });
});

describe("cloud driver simulator channel", () => {
  const T = "2026-09-03T10:00:00.000Z";
  /** The workspace → current-session lookup behind every device command. */
  const currentSession = () =>
    mockGet.mockReturnValueOnce({ kind: "cloud", session_id: "deus-session-1" } as never);

  it("remembers a simulator.status frame in memory and publishes it to the workspace's clients — nothing lands on the row", async () => {
    mockPrepare.mockClear();
    mockPublish.mockClear();
    capturedOnFrame!({
      type: "simulator.status",
      sessionId: "agnt-session-1",
      status: "ready",
      platform: "ios",
      easSessionIdentifier: "eas-1",
      streamUrl: "https://stream.expo.dev/eas-1",
      timestamp: T,
    });

    // The platform is the truth; the driver keeps a cache, not a column.
    expect(mockPrepare).not.toHaveBeenCalledWith(expect.stringContaining("UPDATE workspaces"));
    await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toEqual({
      sessionId: "agnt-session-1",
      status: "ready",
      platform: "ios",
      easSessionIdentifier: "eas-1",
      streamUrl: "https://stream.expo.dev/eas-1",
      timestamp: T,
    });
    expect(mockPublish).toHaveBeenCalledTimes(1);
    expect(published(mockPublish, cloudSimulatorEvents)).toEqual([
      {
        // The device belongs to the workspace: its clients, whichever chat they show.
        scope: { workspaceId: "deus-ws-1" },
        event: {
          workspaceId: "deus-ws-1",
          sessionId: "deus-session-1",
          kind: "status",
          // The platform payload minus `type` — its sessionId is agnt's.
          data: {
            sessionId: "agnt-session-1",
            status: "ready",
            platform: "ios",
            easSessionIdentifier: "eas-1",
            streamUrl: "https://stream.expo.dev/eas-1",
            timestamp: T,
          },
        },
      },
    ]);
  });

  it("never keeps a stream URL past a terminal status, whatever the frame says", async () => {
    mockPublish.mockClear();
    capturedOnFrame!({
      type: "simulator.status",
      sessionId: "agnt-session-1",
      status: "stopped",
      platform: "ios",
      streamUrl: "https://stream.expo.dev/stale",
      timestamp: T,
    });
    const status = await getCloudSimulatorStatus("deus-ws-1");
    expect(status).toMatchObject({ status: "stopped", platform: "ios" });
    expect(status).not.toHaveProperty("streamUrl");
    // What is published carries the same normalized shape the cache holds.
    expect(mockPublish.mock.calls[0][0]).toBe(cloudSimulatorEvents);
    const [event] = deviceEvents();
    expect(event).toEqual(deviceStatus({ status: "stopped", platform: "ios" }));
    expect(event).not.toHaveProperty("data.streamUrl");
  });

  it("learns the device from the connect snapshot's latestSimulatorStatus", async () => {
    // After a backend restart no simulator.status fires for a device that is
    // already running (and billing) — the snapshot mirror is the only truth.
    mockPublish.mockClear();
    capturedOnFrame!(
      simulatorSnapshot({
        latestSimulatorStatus: {
          type: "simulator.status",
          sessionId: "agnt-session-1",
          status: "ready",
          platform: "android",
          streamUrl: "https://stream.expo.dev/eas-2",
          timestamp: T,
        },
      })
    );
    await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toMatchObject({
      status: "ready",
      platform: "android",
      streamUrl: "https://stream.expo.dev/eas-2",
    });
    expect(deviceEvents()).toContainEqual(deviceStatus({ status: "ready", platform: "android" }));
  });

  it("marks the device stopped when the sandbox parks — the platform's settle frame may ride a socket that is down", async () => {
    // Each boot after a park is a later platform frame (a replay of the
    // pre-park frame would rightly be refused — see the park-replay test).
    let tick = 0;
    const ready = () =>
      capturedOnFrame!({
        type: "simulator.status",
        sessionId: "agnt-session-1",
        status: "ready",
        platform: "ios",
        streamUrl: "https://stream.expo.dev/live",
        timestamp: new Date(Date.parse(T) + ++tick * 1000).toISOString(),
      });
    for (const status of ["stopped", "paused", "error"]) {
      ready();
      mockPublish.mockClear();
      mockInvalidate.mockClear();
      mockRun.mockClear();
      capturedOnFrame!({ type: "workspace.state", data: { status } });
      expect(mockPublish.mock.calls[0][0]).toBe(cloudSimulatorEvents);
      expect(mockRun.mock.invocationCallOrder[0]).toBeLessThan(
        mockPublish.mock.invocationCallOrder[0]
      );
      expect(mockPublish.mock.invocationCallOrder[0]).toBeLessThan(
        mockInvalidate.mock.invocationCallOrder[0]
      );
      // The park is announced (clients drop the URL) and cached.
      const [parked] = deviceEvents();
      expect(parked).toEqual(deviceStatus({ status: "stopped", platform: "ios" }));
      expect(parked).not.toHaveProperty("data.streamUrl");
      const cached = await getCloudSimulatorStatus("deus-ws-1");
      expect(cached).toMatchObject({ status: "stopped" });
      expect(cached).not.toHaveProperty("streamUrl");
    }
    // A live sandbox leaves the device alone.
    ready();
    mockPublish.mockClear();
    capturedOnFrame!({ type: "workspace.state", data: { status: "running" } });
    expect(deviceEvents()).toEqual([]);
    await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toMatchObject({ status: "ready" });
    capturedOnFrame!({ type: "workspace.state", data: { status: "error", recovering: true } });
    await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toMatchObject({ status: "ready" });
  });

  it("stays silent about a workspace no device was ever known for when its sandbox parks", () => {
    mockPublish.mockClear();
    capturedOnFrame!({ type: "workspace.state", data: { status: "stopped" } });
    expect(deviceEvents()).toEqual([]);
  });

  it("lets a parked sandbox override a stale device status in the same snapshot", async () => {
    // The snapshot mirror can be older than the sandbox's own state (an older
    // platform that never settled it): the device cannot outlive its sandbox.
    capturedOnFrame!(
      simulatorSnapshot(
        {
          latestSimulatorStatus: {
            type: "simulator.status",
            sessionId: "agnt-session-1",
            status: "ready",
            platform: "ios",
            streamUrl: "https://stream.expo.dev/stale",
            timestamp: T,
          },
        },
        "stopped"
      )
    );
    const status = await getCloudSimulatorStatus("deus-ws-1");
    expect(status).toMatchObject({ status: "stopped" });
    expect(status).not.toHaveProperty("streamUrl");
  });

  it("forgets every device on identity change — a stream URL is account-scoped", async () => {
    capturedOnFrame!({
      type: "simulator.status",
      sessionId: "agnt-session-1",
      status: "ready",
      platform: "ios",
      streamUrl: "https://stream.expo.dev/a",
      timestamp: T,
    });
    mockPublish.mockClear();
    identityChanged!();
    // The clients hold the same account-scoped caches: one event, with no
    // scope to narrow it (whoever follows the account), tells every store to
    // start over.
    expect(mockPublish.mock.calls[0][0]).toBe(cloudIdentity);
    expect(published(mockPublish, cloudIdentity)).toEqual([
      { scope: {}, event: { generation: expect.any(Number) } },
    ]);
    // Nothing cached and (the default row mock names no provider session) no
    // REST read either: unknown.
    await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toBeNull();
    expect(mockGetSession).not.toHaveBeenCalled();
  });

  it("drops a stale status copy — agnt fans each transition to every session socket, and the copies can interleave", async () => {
    capturedOnFrame!({
      type: "simulator.status",
      sessionId: "agnt-session-1",
      status: "ready",
      platform: "ios",
      streamUrl: "https://stream.expo.dev/live",
      timestamp: "2026-09-03T10:00:05.000Z",
    });
    mockPublish.mockClear();
    // A delayed copy of the earlier `starting` from another socket: older
    // than what the cache holds — dropped, not published; the stream URL and
    // the ready state survive.
    capturedOnFrame!({
      type: "simulator.status",
      sessionId: "agnt-session-1",
      status: "starting",
      platform: "ios",
      timestamp: "2026-09-03T10:00:01.000Z",
    });
    expect(mockPublish).not.toHaveBeenCalled();
    currentSession();
    await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toMatchObject({
      status: "ready",
      streamUrl: "https://stream.expo.dev/live",
    });
    // A genuinely newer transition still applies.
    capturedOnFrame!({
      type: "simulator.status",
      sessionId: "agnt-session-1",
      status: "stopped",
      platform: "ios",
      timestamp: "2026-09-03T10:00:09.000Z",
    });
    expect(mockPublish).toHaveBeenCalledTimes(1);
    expect(deviceEvents()).toEqual([deviceStatus({ status: "stopped", platform: "ios" })]);
    currentSession();
    await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toMatchObject({
      status: "stopped",
    });
  });

  it("keeps a running ios device in front when the android one stops — the other platform's transition says nothing", async () => {
    capturedOnFrame!({
      type: "simulator.status",
      sessionId: "agnt-session-1",
      status: "ready",
      platform: "ios",
      streamUrl: "https://stream.expo.dev/ios",
      timestamp: "2026-09-03T10:00:05.000Z",
    });
    mockPublish.mockClear();
    capturedOnFrame!({
      type: "simulator.status",
      sessionId: "agnt-session-1",
      status: "stopped",
      platform: "android",
      timestamp: "2026-09-03T10:00:06.000Z",
    });
    // The tab still shows the running ios device: nothing published, same read.
    expect(mockPublish).not.toHaveBeenCalled();
    currentSession();
    await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toMatchObject({
      status: "ready",
      platform: "ios",
      streamUrl: "https://stream.expo.dev/ios",
    });
  });

  it("hands the tab to the other platform's device only once the primary is gone", async () => {
    capturedOnFrame!({
      type: "simulator.status",
      sessionId: "agnt-session-1",
      status: "ready",
      platform: "ios",
      streamUrl: "https://stream.expo.dev/ios",
      timestamp: "2026-09-03T10:00:05.000Z",
    });
    mockPublish.mockClear();
    capturedOnFrame!({
      type: "simulator.status",
      sessionId: "agnt-session-1",
      status: "starting",
      platform: "android",
      timestamp: "2026-09-03T10:00:06.000Z",
    });
    // A booting android beside a running ios: ios stays in front.
    expect(mockPublish).not.toHaveBeenCalled();
    capturedOnFrame!({
      type: "simulator.status",
      sessionId: "agnt-session-1",
      status: "stopped",
      platform: "ios",
      timestamp: "2026-09-03T10:00:07.000Z",
    });
    // Now the android device is the workspace's device — its clients hear it.
    expect(mockPublish).toHaveBeenCalledTimes(1);
    expect(deviceEvents()).toEqual([deviceStatus({ status: "starting", platform: "android" })]);
    currentSession();
    await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toMatchObject({
      status: "starting",
      platform: "android",
    });
  });

  it("relays a screenshot the platform fanned out to two sockets once", () => {
    const shot = {
      type: "simulator.screenshot",
      sessionId: "agnt-session-1",
      platform: "ios",
      imageBase64: "AAAA",
      format: "png",
      timestamp: "2026-09-03T10:00:08.000Z",
    };
    mockPublish.mockClear();
    capturedOnFrame!(shot);
    capturedOnFrame!(shot); // the second session socket's copy
    expect(mockPublish).toHaveBeenCalledTimes(1);
    // A genuinely new capture still goes through.
    capturedOnFrame!({ ...shot, timestamp: "2026-09-03T10:00:09.000Z" });
    expect(mockPublish).toHaveBeenCalledTimes(2);
    expect(deviceEvents()).toEqual([
      expect.objectContaining({ workspaceId: "deus-ws-1", kind: "screenshot" }),
      expect.objectContaining({ workspaceId: "deus-ws-1", kind: "screenshot" }),
    ]);
  });

  it("drops a frame from a socket the identity change closed — account A's device never lands under B", async () => {
    const deliver = capturedOnFrame!;
    identityChanged!();
    mockPublish.mockClear();
    deliver({
      type: "simulator.status",
      sessionId: "agnt-session-1",
      status: "ready",
      platform: "ios",
      streamUrl: "https://stream.expo.dev/account-a",
      timestamp: "2026-09-03T10:00:05.000Z",
    });
    expect(publishedText()).not.toContainEqual(expect.stringContaining("account-a"));
    expect(deviceEvents()).toEqual([]);
    currentSession();
    await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toBeNull();
  });

  it("refuses the pre-park state coming back on another socket — same timestamp, dead stream", async () => {
    const ready = {
      type: "simulator.status",
      sessionId: "agnt-session-1",
      status: "ready",
      platform: "ios",
      streamUrl: "https://stream.expo.dev/live",
      timestamp: "2026-09-03T10:00:05.000Z",
    };
    capturedOnFrame!(ready);
    mockPublish.mockClear();
    capturedOnFrame!({ type: "workspace.state", data: { status: "paused" } });
    expect(deviceEvents()).toEqual([deviceStatus({ status: "stopped" })]);
    mockPublish.mockClear();
    // The other session socket's late copy of the very last platform frame.
    capturedOnFrame!(ready);
    expect(mockPublish).not.toHaveBeenCalled();
    currentSession();
    await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toMatchObject({
      status: "stopped",
    });
    // A genuinely later boot applies.
    capturedOnFrame!({ ...ready, status: "starting", timestamp: "2026-09-03T10:00:09.000Z" });
    currentSession();
    await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toMatchObject({
      status: "starting",
      streamUrl: "https://stream.expo.dev/live",
    });
  });

  it("keeps a status that landed on the socket while the REST read was in flight", async () => {
    mockGet.mockReturnValueOnce({
      kind: "cloud",
      session_id: "deus-session-1",
      provider_session_id: "agnt-session-1",
    } as never);
    let answer!: (value: unknown) => void;
    mockGetSession.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const read = getCloudSimulatorStatus("deus-ws-1");
    await Promise.resolve();
    capturedOnFrame!({
      type: "simulator.status",
      sessionId: "agnt-session-1",
      status: "ready",
      platform: "ios",
      streamUrl: "https://stream.expo.dev/live",
      timestamp: "2026-09-03T10:00:09.000Z",
    });
    // Computed before the frame: older, must not win.
    answer({
      simulator: {
        session_id: "agnt-session-1",
        status: "starting",
        platform: "ios",
        timestamp: "2026-09-03T10:00:01.000Z",
      },
    });
    await expect(read).resolves.toMatchObject({
      status: "ready",
      streamUrl: "https://stream.expo.dev/live",
    });
  });

  it("does not let a stale 'no device' REST answer erase a status that landed meanwhile", async () => {
    mockGet.mockReturnValueOnce({
      kind: "cloud",
      session_id: "deus-session-1",
      provider_session_id: "agnt-session-1",
    } as never);
    let answer!: (value: unknown) => void;
    mockGetSession.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const read = getCloudSimulatorStatus("deus-ws-1");
    await Promise.resolve();
    capturedOnFrame!({
      type: "simulator.status",
      sessionId: "agnt-session-1",
      status: "starting",
      platform: "android",
      timestamp: "2026-09-03T10:00:09.000Z",
    });
    answer({ simulator: null });
    await expect(read).resolves.toMatchObject({ status: "starting", platform: "android" });
    currentSession();
    await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toMatchObject({
      status: "starting",
    });
  });

  it("discards a REST answer that started under the previous identity — account A's device must not land under B", async () => {
    mockGet.mockReturnValueOnce({
      kind: "cloud",
      session_id: "deus-session-1",
      provider_session_id: "agnt-session-1",
    } as never);
    let answer!: (value: unknown) => void;
    mockGetSession.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const read = getCloudSimulatorStatus("deus-ws-1");
    await Promise.resolve();
    mockPublish.mockClear();
    identityChanged!();
    answer({
      simulator: {
        session_id: "agnt-session-1",
        status: "ready",
        platform: "ios",
        stream_url: "https://stream.expo.dev/account-a",
        timestamp: T,
      },
    });
    await expect(read).resolves.toBeNull();
    expect(publishedText()).not.toContainEqual(expect.stringContaining("account-a"));
    expect(deviceEvents()).toEqual([]);
    // Nothing cached: the next read asks the platform again.
    mockGet.mockReturnValueOnce({
      kind: "cloud",
      session_id: "deus-session-1",
      provider_session_id: "agnt-session-1",
    } as never);
    mockGetSession.mockResolvedValueOnce({ simulator: null });
    await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toBeNull();
    expect(mockGetSession).toHaveBeenCalledTimes(2);
  });

  it("refuses a timestamp-less replay after a park — only a frame that proves it is newer restarts the device", async () => {
    capturedOnFrame!({
      type: "simulator.status",
      sessionId: "agnt-session-1",
      status: "ready",
      platform: "ios",
      streamUrl: "https://stream.expo.dev/live",
      timestamp: "2026-09-03T10:00:05.000Z",
    });
    capturedOnFrame!({ type: "workspace.state", data: { status: "paused" } });
    mockPublish.mockClear();
    capturedOnFrame!({
      type: "simulator.status",
      sessionId: "agnt-session-1",
      status: "ready",
      platform: "ios",
      streamUrl: "https://stream.expo.dev/live",
    });
    expect(mockPublish).not.toHaveBeenCalled();
    currentSession();
    const status = await getCloudSimulatorStatus("deus-ws-1");
    expect(status).toMatchObject({ status: "stopped" });
    expect(status).not.toHaveProperty("streamUrl");
  });

  it("keeps a park against the REST mirror of the pre-park frame, and takes a later boot from it", async () => {
    capturedOnFrame!({
      type: "simulator.status",
      sessionId: "agnt-session-1",
      status: "ready",
      platform: "ios",
      streamUrl: "https://stream.expo.dev/live",
      timestamp: "2026-09-03T10:00:05.000Z",
    });
    capturedOnFrame!({ type: "workspace.state", data: { status: "paused" } });
    socketOpen = false;
    try {
      const row = () =>
        mockGet.mockReturnValueOnce({
          kind: "cloud",
          session_id: "deus-session-1",
          provider_session_id: "agnt-session-1",
        } as never);
      row();
      mockGetSession.mockResolvedValueOnce({
        simulator: {
          session_id: "agnt-session-1",
          status: "ready",
          platform: "ios",
          stream_url: "https://stream.expo.dev/live",
          timestamp: "2026-09-03T10:00:05.000Z",
        },
      });
      mockPublish.mockClear();
      const parked = await getCloudSimulatorStatus("deus-ws-1");
      expect(parked).toMatchObject({ status: "stopped" });
      expect(parked).not.toHaveProperty("streamUrl");
      expect(mockPublish).not.toHaveBeenCalled();
      row();
      mockGetSession.mockResolvedValueOnce({
        simulator: {
          session_id: "agnt-session-1",
          status: "starting",
          platform: "ios",
          timestamp: "2026-09-03T10:00:09.000Z",
        },
      });
      await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toMatchObject({
        status: "starting",
      });
      // The replacement reached the workspace's clients, not just the requester.
      expect(deviceEvents()).toEqual([deviceStatus({ status: "starting" })]);
    } finally {
      socketOpen = true;
    }
  });

  it("publishes what a REST read changed to the workspace's clients, and a gone when the platform knows of no device any more", async () => {
    socketOpen = false;
    try {
      const row = () =>
        mockGet.mockReturnValueOnce({
          kind: "cloud",
          session_id: "deus-session-1",
          provider_session_id: "agnt-session-1",
        } as never);
      row();
      mockGetSession.mockResolvedValueOnce({
        simulator: {
          session_id: "agnt-session-1",
          status: "starting",
          platform: "ios",
          timestamp: T,
        },
      });
      mockPublish.mockClear();
      await getCloudSimulatorStatus("deus-ws-1");
      expect(mockPublish).toHaveBeenCalledTimes(1);
      expect(published(mockPublish, cloudSimulatorEvents)).toMatchObject([
        {
          scope: { workspaceId: "deus-ws-1" },
          event: { workspaceId: "deus-ws-1", kind: "status", data: { status: "starting" } },
        },
      ]);
      // Same answer again: nothing to tell.
      row();
      mockGetSession.mockResolvedValueOnce({
        simulator: {
          session_id: "agnt-session-1",
          status: "starting",
          platform: "ios",
          timestamp: T,
        },
      });
      mockPublish.mockClear();
      await getCloudSimulatorStatus("deus-ws-1");
      expect(mockPublish).not.toHaveBeenCalled();
      // The device is gone from the platform: every client of the workspace drops it.
      row();
      mockGetSession.mockResolvedValueOnce({ simulator: null });
      await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toBeNull();
      expect(mockPublish.mock.calls[0][0]).toBe(cloudSimulatorEvents);
      expect(published(mockPublish, cloudSimulatorEvents)[0]).toMatchObject({
        scope: { workspaceId: "deus-ws-1" },
        event: { workspaceId: "deus-ws-1", kind: "gone" },
      });
    } finally {
      socketOpen = true;
    }
  });

  it("reads the status through an older provisioned chat when the current one has no platform session yet", async () => {
    // A fresh chat next to a running device: its own provider_session_id is
    // null, but the device belongs to the workspace's sandbox, which the
    // older chat's platform session reports just as well.
    mockGet.mockReturnValueOnce({
      kind: "cloud",
      session_id: "deus-session-2",
      provider_session_id: null,
    } as never);
    mockGet.mockReturnValueOnce({ provider_session_id: "agnt-session-old" } as never);
    mockGetSession.mockResolvedValueOnce({
      simulator: {
        session_id: "agnt-session-old",
        status: "ready",
        platform: "android",
        stream_url: "https://stream.expo.dev/old",
        timestamp: T,
      },
    });
    await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toMatchObject({
      status: "ready",
      platform: "android",
      streamUrl: "https://stream.expo.dev/old",
    });
    expect(mockGetSession).toHaveBeenCalledWith("agnt-session-old", expect.anything());
    expect(mockPrepare).toHaveBeenCalledWith(
      expect.stringContaining("provider_session_id IS NOT NULL")
    );
  });

  it("answers the platform's REST status when nothing was seen on a socket yet, then serves the cache", async () => {
    mockGet.mockReturnValueOnce({
      kind: "cloud",
      session_id: "deus-session-1",
      provider_session_id: "agnt-session-1",
    } as never);
    mockGetSession.mockResolvedValueOnce({
      simulator: {
        session_id: "agnt-session-1",
        status: "ready",
        platform: "ios",
        eas_session_identifier: "eas-9",
        stream_url: "https://stream.expo.dev/rest",
        timestamp: T,
      },
    });
    await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toEqual({
      status: "ready",
      platform: "ios",
      easSessionIdentifier: "eas-9",
      streamUrl: "https://stream.expo.dev/rest",
      timestamp: T,
    });
    expect(mockGetSession).toHaveBeenCalledWith(
      "agnt-session-1",
      // Bounded: a stalled platform connection must not pin the request.
      expect.objectContaining({ baseUrl: "https://agnt.test", signal: expect.any(AbortSignal) })
    );
    await getCloudSimulatorStatus("deus-ws-1");
    expect(mockGetSession).toHaveBeenCalledTimes(1);
  });

  it("answers null when the platform knows of no device", async () => {
    mockGet.mockReturnValueOnce({
      kind: "cloud",
      session_id: "deus-session-1",
      provider_session_id: "agnt-session-1",
    } as never);
    mockGetSession.mockResolvedValueOnce({ simulator: null });
    await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toBeNull();
  });

  it("publishes screenshots and action results to the workspace's clients without touching the row (live-only by design)", () => {
    mockRun.mockClear();
    mockPublish.mockClear();
    capturedOnFrame!({
      type: "simulator.screenshot",
      sessionId: "agnt-session-1",
      platform: "ios",
      imageBase64: "iVBORw0KGgo=",
      format: "png",
      timestamp: T,
    });
    capturedOnFrame!({
      type: "simulator.action_result",
      sessionId: "agnt-session-1",
      platform: "ios",
      verb: "press",
      args: ["ref-3"],
      success: true,
      output: "pressed ref-3",
      timestamp: T,
    });

    expect(mockRun).not.toHaveBeenCalled();
    // Nothing but the two device events went out, both under the workspace's scope.
    expect(mockPublish).toHaveBeenCalledTimes(2);
    const events = deviceEvents();
    expect(events.map((e) => e.kind)).toEqual(["screenshot", "action_result"]);
    expect(events[0]).toEqual({
      workspaceId: "deus-ws-1",
      sessionId: "deus-session-1",
      kind: "screenshot",
      data: {
        sessionId: "agnt-session-1",
        platform: "ios",
        imageBase64: "iVBORw0KGgo=",
        format: "png",
        timestamp: T,
      },
    });
    expect(events[1]).toMatchObject({
      workspaceId: "deus-ws-1",
      data: { verb: "press", success: true },
    });
    // Live-only: the stream keeps nothing for a client that was away.
    expect(cloudSimulatorEvents.resumable).toBe(false);
  });

  it("drops a malformed simulator frame at the seam, with a warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      mockRun.mockClear();
      mockPublish.mockClear();
      capturedOnFrame!({ type: "simulator.status", sessionId: "agnt-session-1", status: 7 });
      expect(mockPublish).not.toHaveBeenCalled();
      expect(mockRun).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("simulator"));
    } finally {
      warn.mockRestore();
    }
  });

  it("sends simulator.start / simulator.stop on the workspace's current session channel", async () => {
    currentSession();
    await startCloudSimulator("deus-ws-1", "ios");
    expect(mockSend).toHaveBeenLastCalledWith({
      type: "simulator.start",
      data: { platform: "ios" },
    });

    // Omitted platform = the workspace default (start) / every device (stop).
    currentSession();
    await stopCloudSimulator("deus-ws-1");
    expect(mockSend).toHaveBeenLastCalledWith({ type: "simulator.stop", data: {} });
  });

  it("refuses device commands outside cloud workspaces", async () => {
    mockGet.mockReturnValueOnce({
      kind: "worktree",
      current_session_id: "deus-session-1",
    } as never);
    await expect(startCloudSimulator("deus-ws-local")).rejects.toThrow(/cloud workspaces/);
    expect(mockSend).not.toHaveBeenCalledWith(expect.objectContaining({ type: "simulator.start" }));
  });

  it("narrows the platform param and rejects anything but ios/android", () => {
    expect(parseCloudSimulatorPlatform(undefined)).toBeUndefined();
    expect(parseCloudSimulatorPlatform("android")).toBe("android");
    expect(() => parseCloudSimulatorPlatform("visionos")).toThrow(/ios|android/);
  });

  it("resolves an exec by requestId with the platform's verdict verbatim — a failed verb is a result, not an exception", async () => {
    currentSession();
    const pending = execCloudSimulator("deus-ws-1", { verb: "press", args: ["ref-9"] });
    await vi.waitFor(() =>
      expect(mockSend).toHaveBeenCalledWith(
        expect.objectContaining({ type: "simulator.exec.request" })
      )
    );
    const sent = mockSend.mock.calls.at(-1)![0] as { data: Record<string, unknown> };
    expect(sent.data).toEqual({ requestId: expect.any(String), verb: "press", args: ["ref-9"] });

    // The response is FLAT (no `data` wrapper), unlike diff/fs.
    capturedOnFrame!({
      type: "simulator.exec.response",
      sessionId: "agnt-session-1",
      requestId: sent.data.requestId,
      verb: "press",
      success: false,
      exitCode: 1,
      output: "",
      error: "no element ref-9",
      timestamp: T,
    });
    await expect(pending).resolves.toEqual({
      success: false,
      exitCode: 1,
      output: "",
      error: "no element ref-9",
    });
  });

  it("times out an unanswered exec after 60 s", async () => {
    vi.useFakeTimers();
    try {
      currentSession();
      const pending = execCloudSimulator("deus-ws-1", { verb: "appstate" });
      await vi.waitFor(() =>
        expect(mockSend).toHaveBeenCalledWith(
          expect.objectContaining({ type: "simulator.exec.request" })
        )
      );
      // Attach the expectation BEFORE the clock fires: the rejection lands on
      // the fake clock's macrotask, and a handler added afterwards would leave
      // it flagged as unhandled.
      const outcome = expect(pending).rejects.toThrow(/timed out/);
      await vi.advanceTimersByTimeAsync(60_000);
      await outcome;
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects an oversized exec before touching the socket", async () => {
    // The platform would answer an invalid request with a channel error the
    // pending map cannot correlate — the caller would wait out the timeout.
    await expect(
      execCloudSimulator("deus-ws-1", { verb: "fill", args: Array.from({ length: 9 }, () => "x") })
    ).rejects.toThrow(/at most 8/);
    await expect(execCloudSimulator("deus-ws-1", { verb: "   " })).rejects.toThrow(/verb/);
    expect(mockSend).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "simulator.exec.request" })
    );
  });
});

describe("cloud simulator cache — round six (every platform, ordered REST, registry gap)", () => {
  const T1 = "2026-09-03T10:00:00.000Z";
  const T2 = "2026-09-03T10:05:00.000Z";
  const row = () =>
    mockGet.mockReturnValueOnce({
      kind: "cloud",
      session_id: "deus-session-1",
      provider_session_id: "agnt-session-1",
    } as never);

  it("rehydrates every mirrored platform from the snapshot — a later android stopped must not hide a live ios device", async () => {
    capturedOnFrame!(
      simulatorSnapshot({
        // The newest frame alone (what a pre-mirror platform sends) …
        latestSimulatorStatus: {
          type: "simulator.status",
          sessionId: "agnt-session-1",
          status: "stopped",
          platform: "android",
          timestamp: T2,
        },
        // … and every platform's last status.
        latestSimulatorStatuses: [
          {
            type: "simulator.status",
            sessionId: "agnt-session-1",
            status: "ready",
            platform: "ios",
            streamUrl: "https://stream.expo.dev/ios",
            timestamp: T1,
          },
          {
            type: "simulator.status",
            sessionId: "agnt-session-1",
            status: "stopped",
            platform: "android",
            timestamp: T2,
          },
        ],
      })
    );
    await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toMatchObject({
      status: "ready",
      platform: "ios",
      streamUrl: "https://stream.expo.dev/ios",
    });
  });

  it("reads every platform from a REST detail that mirrors them, not just the newest", async () => {
    row();
    mockGetSession.mockResolvedValueOnce({
      simulator: {
        session_id: "agnt-session-1",
        status: "stopped",
        platform: "android",
        timestamp: T2,
      },
      simulators: [
        {
          session_id: "agnt-session-1",
          status: "ready",
          platform: "ios",
          stream_url: "https://stream.expo.dev/ios",
          timestamp: T1,
        },
        { session_id: "agnt-session-1", status: "stopped", platform: "android", timestamp: T2 },
      ],
    });
    await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toMatchObject({
      status: "ready",
      platform: "ios",
      streamUrl: "https://stream.expo.dev/ios",
    });
  });

  it("reopens the workspace's session when a status read finds no live socket, and leaves a live one alone", async () => {
    // Live socket (the beforeEach connected it): a read is just a read.
    connectCount = 0;
    row();
    await getCloudSimulatorStatus("deus-ws-1");
    expect(connectCount).toBe(0);
    // No socket (this backend restarted): the REST answer is what it is, but
    // the next transition must have a channel to arrive on — nothing else
    // reopens it on mobile, where the Device tab may be the only reader.
    shutdownCloudDriver();
    initCloudDriver(handler);
    connectCount = 0;
    row();
    await getCloudSimulatorStatus("deus-ws-1");
    await vi.waitFor(() => expect(connectCount).toBe(1));
  });

  it("prunes a cached platform the per-platform REST list no longer names", async () => {
    capturedOnFrame!({
      type: "simulator.status",
      sessionId: "agnt-session-1",
      status: "ready",
      platform: "ios",
      streamUrl: "https://stream.expo.dev/ios",
      timestamp: T1,
    });
    capturedOnFrame!({
      type: "simulator.status",
      sessionId: "agnt-session-1",
      status: "stopped",
      platform: "android",
      timestamp: T2,
    });
    socketOpen = false;
    row();
    // The platform's complete list: android only — the ios device is gone.
    mockGetSession.mockResolvedValueOnce({
      simulator: {
        session_id: "agnt-session-1",
        status: "stopped",
        platform: "android",
        timestamp: T2,
      },
      simulators: [
        { session_id: "agnt-session-1", status: "stopped", platform: "android", timestamp: T2 },
      ],
    });
    mockPublish.mockClear();
    await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toMatchObject({
      status: "stopped",
      platform: "android",
    });
    // The primary changed (ready ios → stopped android): the workspace's clients hear it.
    expect(deviceEvents()).toContainEqual(deviceStatus());
    // The REST read also reconnects; subsequent frames come from that channel.
    await ensureCloudSession("deus-session-1");
    // The single-status shape of an older platform prunes nothing.
    capturedOnFrame!({
      type: "simulator.status",
      sessionId: "agnt-session-1",
      status: "ready",
      platform: "ios",
      streamUrl: "https://stream.expo.dev/ios-2",
      timestamp: T2,
    });
    row();
    mockGetSession.mockResolvedValueOnce({
      simulator: {
        session_id: "agnt-session-1",
        status: "stopped",
        platform: "android",
        timestamp: T2,
      },
    });
    await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toMatchObject({
      status: "ready",
      platform: "ios",
    });
    socketOpen = true;
  });

  it("publishes a platformless error to the workspace's clients without caching it — it names a command, not a device", async () => {
    mockPublish.mockClear();
    capturedOnFrame!({
      type: "simulator.status",
      sessionId: "agnt-session-1",
      status: "error",
      error: "SIDECAR_NOT_CONNECTED: sandbox is not connected — retry when running",
      timestamp: T1,
    });
    // The last thing published, on the device stream.
    expect(mockPublish.mock.calls.at(-1)![0]).toBe(cloudSimulatorEvents);
    expect(deviceEvents().at(-1)).toEqual(
      deviceStatus({ status: "error", error: expect.stringMatching(/SIDECAR/) })
    );
    // Nothing to read back: the cache holds devices, and this was none.
    await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toBeNull();
  });

  it("shares one platform read between callers that ask while it is in flight", async () => {
    socketOpen = false;
    let answer!: (value: unknown) => void;
    row();
    mockGetSession.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const a = getCloudSimulatorStatus("deus-ws-1");
    await Promise.resolve();
    row();
    const b = getCloudSimulatorStatus("deus-ws-1");
    answer({
      simulator: {
        session_id: "agnt-session-1",
        status: "ready",
        platform: "ios",
        stream_url: "https://stream.expo.dev/live",
        timestamp: T1,
      },
    });
    await expect(a).resolves.toMatchObject({ status: "ready" });
    await expect(b).resolves.toMatchObject({ status: "ready" });
    expect(mockGetSession).toHaveBeenCalledTimes(1);
    socketOpen = true;
  });
  it("reconciles the cache against a reconnect snapshot's complete list — this session's omitted platform is gone", async () => {
    capturedOnFrame!({
      type: "simulator.status",
      sessionId: "agnt-session-1",
      status: "ready",
      platform: "ios",
      streamUrl: "https://stream.expo.dev/ios",
      timestamp: T1,
    });
    capturedOnFrame!({
      type: "simulator.status",
      sessionId: "agnt-session-1",
      status: "stopped",
      platform: "android",
      timestamp: T1,
    });
    mockPublish.mockClear();
    // The socket reconnects; the ios device was removed meanwhile.
    capturedOnFrame!(
      simulatorSnapshot({
        latestSimulatorStatuses: [
          {
            type: "simulator.status",
            sessionId: "agnt-session-1",
            status: "stopped",
            platform: "android",
            timestamp: T1,
          },
        ],
      })
    );
    await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toMatchObject({
      status: "stopped",
      platform: "android",
    });
    expect(deviceEvents()).toContainEqual(deviceStatus());
    // An empty list: everything this session spoke for is gone.
    capturedOnFrame!(simulatorSnapshot({ latestSimulatorStatuses: [] }));
    expect(deviceEvents()).toContainEqual(
      expect.objectContaining({ workspaceId: "deus-ws-1", kind: "gone" })
    );
    await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toBeNull();
  });

  it.each([null, { platform: "android", status: 42 }, { status: "error" }])(
    "preserves every cached device when a complete mirror contains %j",
    async (malformed) => {
      const ios: SimulatorStatusEvent = {
        type: "simulator.status",
        sessionId: "agnt-session-1",
        status: "ready",
        platform: "ios",
        streamUrl: "https://stream.expo.dev/ios",
        timestamp: T2,
      };
      const android: SimulatorStatusEvent = {
        ...ios,
        platform: "android",
        streamUrl: "https://stream.expo.dev/android",
        timestamp: T1,
      };
      capturedOnFrame!(simulatorSnapshot({ latestSimulatorStatuses: [ios, android] }));
      mockPublish.mockClear();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        capturedOnFrame!({
          ...simulatorSnapshot({}),
          latestSimulatorStatuses: [{ ...ios, status: "stopped" }, malformed],
        });
        expect(mockPublish).not.toHaveBeenCalled();
        await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toMatchObject({
          status: "ready",
          platform: "ios",
          streamUrl: ios.streamUrl,
        });
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("simulator"));
        // The other platform also survived, not just the displayed primary.
        capturedOnFrame!({ ...ios, status: "stopped" });
        await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toMatchObject({
          status: "ready",
          platform: "android",
          streamUrl: android.streamUrl,
        });
      } finally {
        warn.mockRestore();
      }
    }
  );

  it("forwards a newer identical status — the platform answering a retry the same way", async () => {
    const error = {
      type: "simulator.status",
      sessionId: "agnt-session-1",
      status: "error",
      platform: "ios",
      error: "EAS GraphQL error: device quota exhausted",
    };
    capturedOnFrame!({ ...error, timestamp: T1 });
    mockPublish.mockClear();
    // A replay of the same frame (the snapshot mirror): silent.
    capturedOnFrame!({ ...error, timestamp: T1 });
    expect(mockPublish).not.toHaveBeenCalled();
    // The retry failed the same way, later: the clients must hear it (the
    // renderer clears "Booting the device" on any status event).
    capturedOnFrame!({ ...error, timestamp: T2 });
    expect(mockPublish).toHaveBeenCalledTimes(1);
    expect(deviceEvents()).toEqual([deviceStatus({ status: "error", timestamp: T2 })]);
  });

  it("drops a frame from a replaced channel that arrives while nothing is registered for the session", async () => {
    const oldOnFrame = capturedOnFrame!;
    socketOpen = false; // the old socket is not open: the next ensure replaces it
    let release!: (value: { token: string }) => void;
    mockTokenExchange.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
    const next = ensureCloudSession("deus-session-1");
    await Promise.resolve();
    await Promise.resolve();
    // Past `sessions.delete`, parked on the token mint: the registry is empty.
    mockPublish.mockClear();
    oldOnFrame({
      type: "simulator.status",
      sessionId: "agnt-session-1",
      status: "ready",
      platform: "ios",
      streamUrl: "https://stream.expo.dev/stale",
      timestamp: T1,
    });
    expect(mockPublish).not.toHaveBeenCalled();
    socketOpen = true;
    release({ token: "session-jwt" });
    await next;
    // Nothing from the discarded channel reached the cache.
    await expect(getCloudSimulatorStatus("deus-ws-1")).resolves.toBeNull();
  });
});

describe("cloud driver pre-connect hook", () => {
  it("runs the workspace-init hook for the session's workspace before minting the session token", async () => {
    shutdownCloudDriver();
    initCloudDriver(handler);
    mockRunCloudConnectHook.mockClear();
    mockTokenExchange.mockClear();
    const order: string[] = [];
    mockRunCloudConnectHook.mockImplementationOnce(async () => {
      order.push("hook");
    });
    mockTokenExchange.mockImplementationOnce(async () => {
      order.push("token");
      return { token: "session-jwt" };
    });
    await ensureCloudSession("deus-session-1");
    expect(mockRunCloudConnectHook).toHaveBeenCalledWith("deus-ws-1");
    expect(order).toEqual(["hook", "token"]);
  });

  it("never lets a failed refresh cost the connect", async () => {
    shutdownCloudDriver();
    initCloudDriver(handler);
    mockRunCloudConnectHook.mockRejectedValueOnce(new Error("deus-cloud unreachable"));
    await expect(ensureCloudSession("deus-session-1")).resolves.toBeTruthy();
  });
});
