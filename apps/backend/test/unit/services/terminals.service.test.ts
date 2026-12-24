/** How long a terminal lives, what a window that comes to it is sent, and what is refused. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { terminalOutput, type TerminalOutput } from "@shared/api/terminal";
import { TERMINAL_INPUT_MAX, TERMINAL_INPUT_PIECE } from "@shared/terminal";
import type { PtySpec } from "../../../src/services/pty.service";

interface Shell extends PtySpec {
  written: string[];
  resized: string[];
  killed: boolean;
}
const mocks = vi.hoisted(() => ({
  shells: [] as Shell[],
  openPty: vi.fn(),
  openCloudPty: vi.fn(),
  project: vi.fn(),
  invalidate: vi.fn(),
  hint: vi.fn(),
  workspaces: {} as Record<string, Record<string, unknown>>,
  frames: new Map<string, { type: string; data?: unknown }[]>(),
}));
vi.mock("../../../src/services/pty.service", () => ({ openPty: mocks.openPty }));
vi.mock("../../../src/services/agent/cloud/driver", () => ({ openCloudPty: mocks.openCloudPty }));
vi.mock("../../../src/services/project-environment.service", () => ({
  readLocalProjectEnvironment: mocks.project,
  localProjectEnv: (project: { version: number; key?: string }, path: string) => ({
    APP_KEY: project.key ?? "",
    DEUS_ROOT: path,
  }),
}));
vi.mock("../../../src/services/query-engine", () => ({ invalidate: mocks.invalidate }));
vi.mock("../../../src/services/local-servers.service", () => ({
  notifyLocalServerHint: mocks.hint,
}));
vi.mock("../../../src/middleware/workspace-loader", () => ({
  loadWorkspace: (id: string) => ({
    workspace: { id, state: "ready", current_session_id: `chat-${id}`, ...mocks.workspaces[id] },
    workspacePath: `/work/${id}`,
  }),
}));
vi.mock("../../../src/services/ws.service", () => ({
  sendFrame: (connection: string, frame: { type: string }) => {
    mocks.frames.get(connection)?.push(frame);
    return "sent";
  },
}));

import { dropConnection, subscribe } from "../../../src/services/streams";
import {
  closeAllTerminals,
  closeTerminal,
  closeWorkspaceTerminals,
  listTerminals,
  MAX_TERMINALS,
  openTerminal,
  showTerminal,
  writeTerminal,
} from "../../../src/services/terminals.service";

const colors = {
  ansi: Array(16).fill("#010203"),
  foreground: "#aabbcc",
  background: "#112233",
  cursor: "#445566",
};
const [t1, t2, t3] = [1, 2, 3].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
const show = (id: string, cols = 100, rows = 30) => showTerminal({ id, cols, rows, colors });
const shell = () => mocks.shells.at(-1)!;
const print = (text: string, from = shell()) => from.onData(new TextEncoder().encode(text));
/** Let a shell that was asked for start. */
const settle = () => vi.advanceTimersByTimeAsync(0);
async function openShown(id = t1, workspaceId = "w1", command?: string) {
  openTerminal({ workspaceId, id, command });
  show(id);
  await settle();
  return shell();
}

let windows = 0;
/** A window following a terminal: every event it was sent, and the text those add up to. */
function follow(id: string) {
  const connection = `window-${++windows}`;
  const frames: { type: string; data?: unknown }[] = [];
  mocks.frames.set(connection, frames);
  subscribe(connection, "s", terminalOutput, { id });
  /** Everything it is sent, the acknowledgment by its name. */
  const sent = () =>
    frames.map(({ type, data }) => (type === "q:event" ? (data as TerminalOutput) : type));
  /** Everything a window draws: from its first screen on. */
  const events = () => {
    const outputs = sent().filter((each) => typeof each !== "string");
    const first = outputs.findIndex(({ type }) => type === "screen");
    return first < 0 ? [] : outputs.slice(first);
  };
  const text = () =>
    events().reduce((shown, event) => {
      if (event.type === "screen") return event.data;
      return event.type === "data" ? shown + event.data : shown;
    }, "");
  return { frames, sent, events, text };
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.shells.length = 0;
  mocks.workspaces = {};
  mocks.project.mockResolvedValue({ project: { version: 1, key: "from the project" } });
  const start = (spec: PtySpec) => {
    const started: Shell = { ...spec, written: [], resized: [], killed: false };
    mocks.shells.push(started);
    return {
      write: (data: string) => started.written.push(data),
      resize: (cols: number, rows: number) => started.resized.push(`${cols}x${rows}`),
      kill: () => (started.killed = true),
    };
  };
  mocks.openPty.mockImplementation(start);
  mocks.openCloudPty.mockImplementation(async (_chat: string, spec: PtySpec) => start(spec));
  vi.stubEnv("SHELL", "/bin/person-shell");
});
afterEach(() => {
  closeAllTerminals();
  for (const connection of mocks.frames.keys()) dropConnection(connection);
  mocks.frames.clear();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("a terminal's life", () => {
  it("is listed once opened, and its shell starts when a window shows it, at that size", async () => {
    openTerminal({ workspaceId: "w1", id: t1 });
    expect(listTerminals("w1")).toEqual([{ id: t1, title: "Terminal 1" }]);
    expect(mocks.invalidate).toHaveBeenCalledExactlyOnceWith(["terminals"], {
      workspaceIds: ["w1"],
    });
    await settle();
    expect(mocks.shells).toHaveLength(0);

    show(t1, 120, 40);
    await settle();
    expect(shell()).toMatchObject({
      command: "/bin/person-shell",
      args: [],
      cwd: "/work/w1",
      cols: 120,
      rows: 40,
      env: { APP_KEY: "from the project", DEUS_ROOT: "/work/w1" },
    });
  });

  it("runs on with no window following, and shows the next one what it missed", async () => {
    await openShown();
    print("before\r\n");
    print("while nobody looks\r\n");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(shell().killed).toBe(false);
    const window = follow(t1);
    expect(window.text()).toContain("before\r\nwhile nobody looks");
    show(t1);
    await settle();
    expect(mocks.shells).toHaveLength(1);
  });

  it("ends with its tab, and the shorter list is out before the close is answered", async () => {
    const closed = await openShown();
    mocks.invalidate.mockClear();
    mocks.invalidate.mockImplementationOnce(() => expect(listTerminals("w1")).toEqual([]));
    closeTerminal(t1);
    expect(mocks.invalidate).toHaveBeenCalledExactlyOnceWith(["terminals"], {
      workspaceIds: ["w1"],
    });
    expect(closed.killed).toBe(true);
    // Another window can have closed it first.
    expect(() => closeTerminal(t1)).not.toThrow();
  });

  it("ends with its workspace, and only with its own", async () => {
    const first = await openShown(t1, "w1");
    const second = await openShown(t2, "w1");
    const other = await openShown(t3, "w2");
    closeWorkspaceTerminals("w1");
    expect([first.killed, second.killed, other.killed]).toEqual([true, true, false]);
    expect(listTerminals("w1")).toEqual([]);
    expect(listTerminals("w2")).toHaveLength(1);
  });

  it("ends with Deus", async () => {
    const shells = [await openShown(t1, "w1"), await openShown(t2, "w2")];
    closeAllTerminals();
    expect(shells.map(({ killed }) => killed)).toEqual([true, true]);
  });

  it("never leaves a shell behind that started while its terminal was closed", async () => {
    openTerminal({ workspaceId: "w1", id: "local" });
    show("local");
    closeWorkspaceTerminals("w1");
    await settle();
    expect(mocks.shells).toHaveLength(0);

    mocks.workspaces.cloud = { kind: "cloud" };
    let answer!: () => void;
    const kill = vi.fn();
    mocks.openCloudPty.mockReturnValueOnce(
      new Promise((resolve) => (answer = () => resolve({ write: vi.fn(), resize: vi.fn(), kill })))
    );
    openTerminal({ workspaceId: "cloud", id: "remote" });
    show("remote");
    await settle();
    closeWorkspaceTerminals("cloud");
    answer();
    await settle();
    expect(kill).toHaveBeenCalledOnce();
  });

  it("is not given a shell that ended before it was handed over", async () => {
    mocks.workspaces.w1 = { kind: "cloud" };
    const kill = vi.fn();
    mocks.openCloudPty.mockImplementationOnce(async (_chat: string, spec: PtySpec) => {
      spec.onExit(1);
      return { write: vi.fn(), resize: vi.fn(), kill };
    });
    openTerminal({ workspaceId: "w1", id: t1 });
    show(t1);
    await settle();
    expect(kill).toHaveBeenCalledOnce();
    expect(follow(t1).text()).toContain("press Enter to restart");
    writeTerminal({ id: t1, data: "\r" });
    await settle();
    expect(mocks.shells).toHaveLength(1);
  });

  it("says nothing more once closed", async () => {
    const closed = await openShown();
    const window = follow(t1);
    closeTerminal(t1);
    const sent = window.frames.length;
    print("late", closed);
    closed.onExit(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(window.frames).toHaveLength(sent);
  });
});

describe("a shell that ends", () => {
  it("leaves its words and says how to go on", async () => {
    const ended = await openShown();
    print("last words\r\n");
    ended.onExit(0);
    expect(listTerminals("w1")).toHaveLength(1);
    const text = follow(t1).text();
    expect(text).toContain("last words");
    expect(text).toContain("Session ended — press Enter to restart");
  });

  it("starts again on Enter and on nothing else, on a clean screen at the size it had", async () => {
    const ended = await openShown();
    print("last words\r\n");
    ended.onExit(0);
    const window = follow(t1);
    writeTerminal({ id: t1, data: "abc" });
    await settle();
    expect(mocks.shells).toHaveLength(1);

    writeTerminal({ id: t1, data: "\r" });
    // Held down, or pressed in two windows.
    writeTerminal({ id: t1, data: "\r" });
    await settle();
    expect(mocks.shells).toHaveLength(2);
    expect(shell()).toMatchObject({ cols: 100, rows: 30 });
    // The second is typed into the shell that the first one started.
    expect(shell().written).toEqual(["\r"]);
    print("$ ");
    expect(window.text()).toContain("$ ");
    expect(window.text()).not.toContain("last words");
    expect(follow(t1).text()).not.toContain("last words");
  });

  it("ignores the shell it had before", async () => {
    const ended = await openShown();
    ended.onExit(0);
    writeTerminal({ id: t1, data: "\r" });
    await settle();
    const window = follow(t1);
    print("late", ended);
    ended.onExit(1);
    writeTerminal({ id: t1, data: "ls" });
    expect(shell().written).toEqual(["ls"]);
    expect(ended.written).toEqual([]);
    expect(window.events()).toHaveLength(1);
    expect(follow(t1).text()).not.toMatch(/late|Session ended/);
  });

  it("says why it could not start, and tries again on Enter", async () => {
    mocks.openPty.mockImplementationOnce(() => {
      throw new Error("no such shell");
    });
    openTerminal({ workspaceId: "w1", id: t1 });
    show(t1);
    await settle();
    const text = follow(t1).text();
    expect(text).toContain("Failed to start terminal: no such shell");
    expect(text).toContain("Press Enter to retry");
    writeTerminal({ id: t1, data: "\r" });
    await settle();
    expect(mocks.shells).toHaveLength(1);
  });
});

describe("a command to run", () => {
  it("is typed once, however often the terminal is shown", async () => {
    const { written } = await openShown(t1, "w1", "bun run dev");
    await vi.advanceTimersByTimeAsync(299);
    expect(written).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(written).toEqual(["bun run dev\n"]);
    show(t1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(written).toEqual(["bun run dev\n"]);
  });

  it("waits for a shell that starts", async () => {
    mocks.openPty.mockImplementationOnce(() => {
      throw new Error("not now");
    });
    openTerminal({ workspaceId: "w1", id: t1, command: "bun run dev" });
    show(t1);
    await vi.advanceTimersByTimeAsync(1_000);
    writeTerminal({ id: t1, data: "\r" });
    await vi.advanceTimersByTimeAsync(300);
    expect(shell().written).toEqual(["bun run dev\n"]);
  });

  it("is not lost to a shell that ends before it could take it", async () => {
    const early = await openShown(t1, "w1", "bun run dev");
    await vi.advanceTimersByTimeAsync(100);
    early.onExit(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(early.written).toEqual([]);
    writeTerminal({ id: t1, data: "\r" });
    await vi.advanceTimersByTimeAsync(300);
    expect(shell().written).toEqual(["bun run dev\n"]);
  });

  it("is not typed again after a restart", async () => {
    const first = await openShown(t1, "w1", "bun run dev");
    await vi.advanceTimersByTimeAsync(300);
    first.onExit(0);
    writeTerminal({ id: t1, data: "\r" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(shell().written).toEqual([]);
  });

  it("is not typed into a terminal closed meanwhile", async () => {
    const { written } = await openShown(t1, "w1", "bun run dev");
    closeTerminal(t1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(written).toEqual([]);
  });
});

describe("what is typed before the shell can take it", () => {
  const type = (data: string) => writeTerminal({ id: t1, data });

  it("is kept, in order, and typed once it is up", async () => {
    openTerminal({ workspaceId: "w1", id: t1 });
    type("ec");
    show(t1);
    type("ho ");
    await settle();
    type("hi\r");
    expect(shell().written).toEqual(["echo ", "hi\r"]);
  });

  it("goes after the command", async () => {
    openTerminal({ workspaceId: "w1", id: t1, command: "bun run dev" });
    show(t1);
    type("y");
    await settle();
    type("es\r");
    await vi.advanceTimersByTimeAsync(300);
    type("more");
    expect(shell().written).toEqual(["bun run dev\nyes\r", "more"]);
  });

  it("is typed whole when it is a long paste, in the pieces a window sends", async () => {
    const paste = ["a", "b", "c"].map((letter) => letter.repeat(TERMINAL_INPUT_PIECE));
    openTerminal({ workspaceId: "w1", id: t1, command: "bun run dev" });
    show(t1);
    type(paste[0]);
    // Its shell is up, and the command waits.
    await settle();
    type(paste[1]);
    type(paste[2]);
    type("\r");
    expect(shell().written).toEqual([]);
    await vi.advanceTimersByTimeAsync(300);
    expect(shell().written.join("") === `bun run dev\n${paste.join("")}\r`).toBe(true);
  });

  it("is refused once there is more than is kept, and what was kept is typed", async () => {
    const piece = "x".repeat(TERMINAL_INPUT_MAX);
    const kept = (8 * 1024 * 1024) / TERMINAL_INPUT_MAX;
    openTerminal({ workspaceId: "w1", id: t1 });
    show(t1);
    for (let count = 0; count < kept; count++) type(piece);
    expect(() => type("x")).toThrow("This terminal is still starting.");
    await settle();
    expect(shell().written.join("") === piece.repeat(kept)).toBe(true);
  });

  it("is not typed into the shell that a retry starts", async () => {
    mocks.openPty.mockImplementationOnce(() => {
      throw new Error("not now");
    });
    openTerminal({ workspaceId: "w1", id: t1 });
    show(t1);
    type("rm -r build\r");
    await settle();
    type("\r");
    await settle();
    expect(shell().written).toEqual([]);
  });
});

describe("the shell's surroundings", () => {
  it("opens a repair shell when the project's settings cannot be read", async () => {
    mocks.project.mockRejectedValueOnce(new Error("Invalid .deus/environment.json"));
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    await openShown();
    expect(shell().env).toEqual({ APP_KEY: "", DEUS_ROOT: "/work/w1" });
    expect(warning).toHaveBeenCalledOnce();
    warning.mockRestore();
  });

  it("runs a cloud workspace's shell on its cloud computer", async () => {
    mocks.workspaces.w1 = { kind: "cloud" };
    await openShown();
    expect(mocks.openPty).not.toHaveBeenCalled();
    expect(mocks.openCloudPty).toHaveBeenCalledExactlyOnceWith(
      "chat-w1",
      expect.objectContaining({ cols: 100, rows: 30 })
    );
    print("listening on http://localhost:3000\r\n");
    expect(mocks.hint).not.toHaveBeenCalled();
  });

  it("catches up with a size asked for while a cloud computer answered", async () => {
    mocks.workspaces.w1 = { kind: "cloud" };
    openTerminal({ workspaceId: "w1", id: t1 });
    show(t1, 80, 24);
    show(t1, 120, 40);
    await settle();
    expect(shell()).toMatchObject({ cols: 80, rows: 24, resized: ["120x40"] });
  });

  it("tells what looks for local servers what a local terminal printed", async () => {
    await openShown();
    print("listening on http://localhost:3000\r\n");
    expect(mocks.hint).toHaveBeenCalledExactlyOnceWith("listening on http://localhost:3000\r\n");
  });
});

describe("a window that comes to a terminal", () => {
  it("is sent what waited for the others, the screen that has it, then only what comes next", async () => {
    await openShown();
    print("one ");
    const early = follow(t1);
    // The first is sent at once. The second still waits when the next window comes.
    print("two ");
    print("three ");
    const late = follow(t1);
    print("four ");
    await vi.advanceTimersByTimeAsync(10);
    const screen = { type: "screen", cols: 100, rows: 30 };
    // A window draws nothing before its first screen (`drawOutput`).
    expect(late.sent()).toEqual([
      { type: "data", data: "three " },
      { ...screen, data: expect.stringContaining("one two three ") },
      "q:subscribed",
      { type: "data", data: "four " },
    ]);
    expect(early.sent()).toEqual([
      { ...screen, data: expect.not.stringContaining("two") },
      "q:subscribed",
      { type: "data", data: "two " },
      { type: "data", data: "three " },
      { type: "data", data: "four " },
    ]);
  });

  it("is sent nothing of a terminal that is closed", () => {
    expect(follow(t2).frames.map(({ type }) => type)).toEqual(["q:subscribed"]);
  });

  it("sets the size for all, and says it only when it is another", async () => {
    await openShown();
    const window = follow(t1);
    show(t1, 100, 30);
    expect(shell().resized).toEqual([]);
    show(t1, 90, 20);
    expect(shell().resized).toEqual(["90x20"]);
    expect(window.events().slice(1)).toEqual([{ type: "size", cols: 90, rows: 20 }]);
    expect(follow(t1).events()[0]).toMatchObject({ cols: 90, rows: 20 });
  });

  it("leaves it to the backend to answer the program, in the colours last shown", async () => {
    const { written } = await openShown();
    follow(t1);
    follow(t1);
    print("\x1b[6n\x1b]11;?\x07");
    expect(written).toEqual(["\x1b[1;1R", "\x1b]11;rgb:1111/2222/3333\x1b\\"]);
    showTerminal({ id: t1, cols: 100, rows: 30, colors: { ...colors, background: "#ffffff" } });
    print("\x1b]11;?\x07");
    expect(written[2]).toBe("\x1b]11;rgb:ffff/ffff/ffff\x1b\\");
  });
});

describe("what is refused", () => {
  it("opens an id once in its workspace, and never in another", () => {
    openTerminal({ workspaceId: "w1", id: t1, title: "Dev server" });
    mocks.invalidate.mockClear();
    openTerminal({ workspaceId: "w1", id: t1, title: "Another" });
    expect(listTerminals("w1")).toEqual([{ id: t1, title: "Dev server" }]);
    expect(mocks.invalidate).not.toHaveBeenCalled();
    expect(() => openTerminal({ workspaceId: "w2", id: t1 })).toThrow(
      "This terminal belongs to another workspace."
    );
    expect(listTerminals("w2")).toEqual([]);
  });

  it("opens none in a workspace that is archived or has not started", () => {
    mocks.workspaces.w1 = { state: "archived" };
    expect(() => openTerminal({ workspaceId: "w1", id: t1 })).toThrow("archived");
    mocks.workspaces.w1 = { state: "initializing", current_session_id: null };
    expect(() => openTerminal({ workspaceId: "w1", id: t1 })).toThrow("has not started yet");
    expect(listTerminals("w1")).toEqual([]);
  });

  it("keeps a limited number, in all workspaces together", () => {
    for (let i = 0; i < MAX_TERMINALS; i++)
      openTerminal({ workspaceId: i % 2 ? "w1" : "w2", id: `t${i}` });
    expect(() => openTerminal({ workspaceId: "w3", id: "more" })).toThrow(
      "50 terminals are open, the most Deus keeps. Close one to open another."
    );
    closeTerminal("t0");
    openTerminal({ workspaceId: "w3", id: "more" });
    expect(listTerminals("w3")).toHaveLength(1);
  });

  it("shows and types into only what is open", () => {
    expect(() => show("gone")).toThrow("This terminal is closed.");
    expect(() => writeTerminal({ id: "gone", data: "x" })).toThrow("This terminal is closed.");
  });
});

it("numbers a terminal by the lowest number its workspace is not using", () => {
  openTerminal({ workspaceId: "w1", id: "a" });
  openTerminal({ workspaceId: "w1", id: "b" });
  openTerminal({ workspaceId: "w1", id: "c", title: "Dev server" });
  openTerminal({ workspaceId: "w2", id: "d" });
  closeTerminal("a");
  openTerminal({ workspaceId: "w1", id: "e" });
  openTerminal({ workspaceId: "w1", id: "f" });
  expect(listTerminals("w1").map(({ title }) => title)).toEqual([
    "Terminal 2",
    "Dev server",
    "Terminal 1",
    "Terminal 3",
  ]);
});
