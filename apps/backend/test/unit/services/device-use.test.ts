import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deviceUse } from "@shared/api/device-controls";
import { SCHEMA_SQL } from "@shared/schema";
import { deviceUseWatch } from "../../../src/services/device-use";
import { dropConnection, subscribe } from "../../../src/services/streams";
import "../../../src/api/device-controls";

// agent-device's records in a folder of their own, and the watcher moved by hand: what a window
// is told is read off the wire.
const { watch, windows, working } = vi.hoisted(() => ({
  watch: vi.fn(),
  windows: new Map<string, unknown[]>(),
  // Each chat at work, and its turn.
  working: new Map<string, string>(),
}));
let db: Database.Database;
let root: string;
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  watch,
}));
vi.mock("../../../src/lib/database", () => ({ getDatabase: () => db, DB_PATH: ":memory:" }));
vi.mock("../../../src/services/agent/chat-turn", () => ({
  holdingTurn: (id: string) => (working.has(id) ? { turnId: working.get(id) } : undefined),
}));
vi.mock("../../../src/services/ws.service", () => ({
  getConnection: () => ({ caller: { kind: "window" } }),
  sendFrame: (id: string, frame: { type: string; data?: unknown }) => {
    if (frame.type === "q:event") windows.get(id)?.push(frame.data);
  },
}));

const udid = "00000000-0000-4000-8000-00000000000A";
const other = "00000000-0000-4000-8000-00000000000B";
const phone = { workspaceId: "shop", platform: "ios", deviceId: udid } as const;
const claude = { sessionId: "claude", touch: null, recordingSince: null };

/** What a window that opens the phone is told, from the first word on. */
function open(name = "window", device: typeof deviceUse.scope._output = phone) {
  const told: unknown[] = [];
  windows.set(name, told);
  subscribe(name, "use", deviceUse, device);
  return told;
}

function claim(changes: object = {}, key = `local:apple:ios:${udid}`) {
  const name = createHash("sha256").update(key).digest("hex");
  const owner = { session: "shop", stateDir: root, ownerPid: process.pid };
  const record = { ...owner, createdAtMs: Date.now(), ...changes };
  writeFileSync(join(root, "claims", `${name}.json`), JSON.stringify(record));
}

/** What the daemon keeps of a recording of the whole screen. Its session has no claim. */
function recordingOf(id: string, daemon: object = {}, lifecycle?: string) {
  const started = { pid: process.pid, processStartTime: "2026-12-28T11:00:00Z" };
  writeFileSync(join(root, "daemon.json"), JSON.stringify({ ...started, ...daemon }));
  writeFileSync(
    join(root, "sessions", "shop", "screen-recording.resource.json"),
    JSON.stringify({ sessionId: "shop", device: { id }, lifecycle })
  );
}

function begin(chat: string, turn: string) {
  working.set(chat, turn);
  db.prepare(
    "INSERT INTO messages (id, session_id, turn_id, role) VALUES (?, ?, ?, 'assistant')"
  ).run(turn, chat, turn);
}
function end(chat: string) {
  const turn = working.get(chat)!;
  working.delete(chat);
  db.prepare("INSERT INTO turns (session_id, turn_id, ended_at) VALUES (?, ?, ?)").run(
    chat,
    turn,
    Date.now()
  );
  deviceUseWatch.released(chat, turn, { ended: true });
}
/** A command as the chat's transcript has it. */
function says(chat: string, command: string) {
  db.prepare(
    "INSERT INTO parts (id, message_id, session_id, type, data) VALUES (?, ?, ?, 'tool', ?)"
  ).run(crypto.randomUUID(), working.get(chat), chat, JSON.stringify({ command }));
}

const log = () => join(root, "sessions", "shop", "events.ndjson");
const changed = (file = join("shop", "events.ndjson")) =>
  watch.mock.lastCall![2]("change", file) as void;
function write(kind: string, command: string, details?: object) {
  const event = { version: 1, ts: new Date().toISOString(), session: "shop", kind, command };
  appendFileSync(log(), JSON.stringify({ ...event, details }) + "\n");
}
/** One command of the agent, as agent-device logs it. */
function run(command: string, details: object = {}) {
  write("request.started", command);
  write("action.recorded", command, details);
  write("request.finished", command, { durationMs: 40 });
  if (watch.mock.calls.length) changed();
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-28T12:00:00Z") });
  root = mkdtempSync(join(tmpdir(), "deus-device-use-"));
  mkdirSync(join(root, "claims"));
  mkdirSync(join(root, "sessions", "shop"), { recursive: true });
  vi.stubEnv("AGENT_DEVICE_CLAIMS_DIR", join(root, "claims"));
  vi.stubEnv("AGENT_DEVICE_STATE_DIR", root);
  watch.mockReset().mockImplementation(() => Object.assign(new EventEmitter(), { close: vi.fn() }));
  db = new Database(":memory:");
  db.exec(SCHEMA_SQL);
  db.exec(`INSERT INTO repositories (id, name, root_path) VALUES ('r', 'App', '/fixture');
    INSERT INTO workspaces (id, repository_id, slug, state) VALUES ('shop', 'r', 'shop', 'ready');
    INSERT INTO sessions (id, workspace_id) VALUES ('claude', 'shop'), ('codex', 'shop');`);
  working.clear();
  begin("claude", "first");
});
afterEach(() => {
  for (const name of windows.keys()) dropConnection(name);
  windows.clear();
  db.close();
  rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("what an agent does with the device on screen", () => {
  it("says whose agent has it, and where it touches", () => {
    claim();
    run("open");
    const told = open();
    expect(told).toEqual([claude]);

    vi.advanceTimersByTime(5000);
    run("press", { x: 196, y: 540, targetLabel: "Add a beach" });
    run("scroll", { x1: 196, y1: 640, x2: 196, y2: 240 });
    expect(told.slice(1)).toEqual([
      { ...claude, touch: { id: expect.any(String), x: 196, y: 540 } },
      { ...claude, touch: { id: expect.any(String), x: 196, y: 640, to: { x: 196, y: 240 } } },
    ]);
  });

  it("knows an iPad and an emulator by their own claims", () => {
    claim({}, `local:apple:ipados:${udid}`);
    run("open");
    expect(open()).toEqual([claude]);
    const emulator = { ...phone, platform: "android", deviceId: "emulator-5554" } as const;
    expect(open("second", emulator)).toEqual([null]);
    claim({}, "local:android:none:emulator-5554");
    changed();
    expect(windows.get("second")).toEqual([null, claude]);
  });

  it.each([
    ["the session holds another device", () => claim({}, `local:apple:ios:${other}`)],
    ["another workspace's session holds it", () => claim({ session: "tides" })],
    ["a session of another Deus holds it", () => claim({ stateDir: join(root, "other") })],
    ["the daemon that held it is gone", () => claim({ ownerPid: 2 ** 30 })],
    ["the claim was given up", () => claim({ abandonedAtMs: Date.now() })],
    ["the claim cannot be read", () => claim({ ownerPid: "?" })],
    ["no chat is working", () => (claim(), working.clear())],
  ])("says nothing when %s", (_, arrange) => {
    arrange();
    run("press", { x: 1, y: 1 });
    expect(open()).toEqual([null]);
  });

  it("sees the agent take the device while its first command still runs", () => {
    const told = open();
    write("request.started", "open");
    changed();
    expect(told).toEqual([null]);
    claim();
    vi.advanceTimersByTime(1000);
    expect(told).toEqual([null, claude]);
  });

  it("lets go when the agent turns to something else, but not in the middle of a command", () => {
    claim();
    write("request.started", "wait");
    const told = open();
    vi.advanceTimersByTime(4 * 60_000);
    expect(told).toEqual([claude]);
    write("request.finished", "wait");
    changed();
    vi.advanceTimersByTime(44_000);
    expect(told).toEqual([claude]);
    vi.advanceTimersByTime(1000);
    expect(told).toEqual([claude, null]);
  });

  it("lets go at once when the turn ends", () => {
    claim();
    run("open");
    const told = open();
    end("claude");
    expect(told).toEqual([claude, null]);
  });

  it("shows a recording for as long as it runs, and never one of an earlier session", () => {
    claim();
    vi.advanceTimersByTime(1000);
    const since = Date.now();
    run("record", { action: "start" });
    const told = open();
    vi.advanceTimersByTime(10 * 60_000);
    expect(told).toEqual([{ ...claude, recordingSince: since }]);
    // The daemon was cut off, so the recording's end is in no log. A new session has the phone.
    claim();
    run("open");
    expect(told.slice(1)).toEqual([claude]);
    run("record", { action: "start" });
    run("record", { action: "stop" });
    expect(told.at(-1)).toEqual(claude);
  });

  it("notices that agent-device was cut off in the middle of a recording", () => {
    claim();
    run("record", { action: "start" });
    const told = open();
    vi.advanceTimersByTime(60_000);
    claim({ ownerPid: 2 ** 30 });
    vi.advanceTimersByTime(60_000);
    expect(told.at(-1)).toBeNull();
  });

  it("sees a session that began with a recording, which has no claim", () => {
    const told = open();
    recordingOf(udid);
    const since = Date.now();
    run("record", { action: "start" });
    vi.advanceTimersByTime(1000);
    run("open");
    run("press", { x: 10, y: 20 });
    const recording = { ...claude, recordingSince: since };
    expect(told.at(1)).toEqual(recording);
    expect(told.at(-1)).toMatchObject({ ...recording, touch: { x: 10, y: 20 } });
    vi.advanceTimersByTime(3000);
    run("record", { action: "stop" });
    expect(told.at(-1)).toEqual(claude);
    run("close");
    expect(told.at(-1)).toBeNull();
    // The record stays behind. The next session has another device.
    claim({}, `local:apple:ios:${other}`);
    run("open");
    expect(told.at(-1)).toBeNull();
  });

  it.each([
    ["was on another device", () => recordingOf(other), "open"],
    ["is of a daemon that is gone", () => recordingOf(udid, { pid: 2 ** 30 }), "open"],
    [
      "is of an earlier daemon",
      () => recordingOf(udid, { processStartTime: "2026-12-28T13:00:00Z" }),
      "open",
    ],
    ["was all the session was for", () => recordingOf(udid), "stop"],
  ])("says nothing when the recording %s", (_, arrange, then) => {
    arrange();
    run("record", { action: "start" });
    if (then === "stop") run("record", { action: "stop" });
    else run("open");
    expect(open()).toEqual([null]);
  });

  it("tells a window that opens later only of a touch that just happened", () => {
    claim();
    open();
    run("press", { x: 10, y: 20 });
    expect(open("soon").at(-1)).toMatchObject({ touch: { x: 10, y: 20 } });
    vi.advanceTimersByTime(3000);
    expect(open("later")).toEqual([claude]);
    run("snapshot");
    expect(windows.get("window")!.at(-1)).toEqual(claude);
    expect(watch).toHaveBeenCalledOnce();
  });

  it("keeps a touch on the phone it was on, when the agent takes another", () => {
    claim();
    run("press", { x: 10, y: 20 });
    vi.advanceTimersByTime(300);
    claim({}, `local:apple:ios:${other}`);
    run("open");
    expect(open("window", { ...phone, deviceId: other })).toEqual([claude]);
  });

  it("reads each line once it is whole, and a log that was started again", () => {
    claim();
    const told = open();
    const line = JSON.stringify({ ts: new Date().toISOString(), kind: "request.started" });
    appendFileSync(log(), "not a record ".repeat(99) + "\n" + line.slice(0, 20));
    changed();
    expect(told).toEqual([null]);
    appendFileSync(log(), line.slice(20) + "\n");
    changed();
    expect(told).toEqual([null, claude]);

    writeFileSync(log(), "");
    write("action.recorded", "press", { x: 7, y: 8 });
    changed();
    expect(told.at(-1)).toMatchObject({ touch: { x: 7, y: 8 } });
  });

  it("names the chat whose agent used a device last, and none when no chat did", () => {
    begin("codex", "other");
    claim();
    run("open");
    const told = open();
    expect(told).toEqual([{ ...claude, sessionId: null }]);
    says("codex", "agent-device open Tides");
    says("claude", "bun test");
    changed();
    expect(told.at(-1)).toEqual({ ...claude, sessionId: "codex" });
    says("claude", "agent-device snapshot");
    changed();
    expect(told.at(-1)).toEqual(claude);
  });

  it("does not take what a finished turn did for the work of the next", () => {
    begin("codex", "other");
    says("codex", "agent-device help");
    claim();
    says("claude", "agent-device press 10 20");
    run("press", { x: 10, y: 20 });
    const told = open();
    end("claude");
    expect(told.at(-1)).toBeNull();
    // Nor does a window that opens now, nor when the same chat goes on with something else.
    expect(open("later")).toEqual([null]);
    begin("claude", "second");
    vi.advanceTimersByTime(2000);
    expect(told.at(-1)).toBeNull();
    says("codex", "agent-device snapshot");
    run("snapshot");
    expect(told.at(-1)).toEqual({ ...claude, sessionId: "codex" });
  });

  it("knows the only chat at work even when a script hides the command", () => {
    says("claude", "agent-device open Tides");
    end("claude");
    begin("codex", "other");
    says("codex", "bun run test:phone");
    vi.advanceTimersByTime(1000);
    claim();
    run("press", { x: 10, y: 20 });
    expect(open()).toMatchObject([{ sessionId: "codex", touch: { x: 10, y: 20 } }]);
  });

  it("stops reading when the last window leaves", () => {
    claim();
    run("open");
    open();
    open("second");
    const { close } = watch.mock.results[0].value;
    dropConnection("window");
    expect(close).not.toHaveBeenCalled();
    dropConnection("second");
    expect(close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});

it("protects the copy while any living agent holds it, even with no viewer", async () => {
  const { agentHoldsSimulator } = await import("../../../src/services/device-use");
  const held = () => agentHoldsSimulator(udid);
  expect(held()).toBe(false);
  claim({ session: "other", stateDir: "elsewhere" }, `local:apple:ipados:${udid}`);
  expect(held()).toBe(true);
  claim({ abandonedAtMs: Date.now() }, `local:apple:ipados:${udid}`);
  expect(held()).toBe(false);
  recordingOf(udid);
  expect(held()).toBe(true);
  recordingOf(udid, {}, "completed");
  expect(held()).toBe(false);
  recordingOf(udid, { pid: 2 ** 30 });
  expect(held()).toBe(false);
  recordingOf(udid);
  // An agent-device session with another name can record without taking a claim.
  expect(agentHoldsSimulator(udid)).toBe(true);
  expect(agentHoldsSimulator(other)).toBe(false);
});
