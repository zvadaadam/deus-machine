/** What a window sends of an input, and what of it reaches a shell that is just starting. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inputSender } from "@/features/terminal/lib/attach";
import { getErrorMessage } from "@shared/lib/errors";
import { TERMINAL_INPUT_MAX } from "@shared/terminal";

/** The backend's shell: what it was given to read, and what lets it come up. */
const shell = vi.hoisted(() => ({ written: [] as string[], comeUp: () => {} }));
vi.mock("../../../apps/backend/src/services/pty.service", () => ({
  openPty: () => ({
    write: (data: string) => shell.written.push(data),
    resize: () => {},
    kill: () => {},
  }),
}));
vi.mock("../../../apps/backend/src/services/agent/cloud/driver", () => ({}));
vi.mock("../../../apps/backend/src/services/project-environment.service", () => ({
  readLocalProjectEnvironment: () =>
    new Promise((resolve) => (shell.comeUp = () => resolve({ project: { version: 1 } }))),
  localProjectEnv: () => ({}),
}));
vi.mock("../../../apps/backend/src/services/query-engine", () => ({ invalidate: () => {} }));
vi.mock("../../../apps/backend/src/services/local-servers.service", () => ({
  notifyLocalServerHint: () => {},
}));
vi.mock("../../../apps/backend/src/services/ws.service", () => ({ sendFrame: () => "sent" }));
vi.mock("../../../apps/backend/src/middleware/workspace-loader", () => ({
  loadWorkspace: () => ({
    workspace: { state: "ready", current_session_id: "chat" },
    workspacePath: "/work",
  }),
}));

import {
  closeAllTerminals,
  openTerminal,
  showTerminal,
  writeTerminal,
} from "../../../apps/backend/src/services/terminals.service";

/** As many characters as a window puts in one message. */
const MOST = TERMINAL_INPUT_MAX / 2;
const PIECE = "x".repeat(MOST);
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe("an input", () => {
  /** What was sent and not answered yet: the test answers. */
  function open() {
    const sent: { piece: string; accept: () => void; refuse: (error: Error) => void }[] = [];
    const refused: string[] = [];
    const send = inputSender(
      (piece) => new Promise<void>((accept, refuse) => sent.push({ piece, accept, refuse })),
      (error) => refused.push(getErrorMessage(error))
    );
    return { send, sent, refused, pieces: () => sent.map(({ piece }) => piece) };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve));

  it("goes in pieces, each once the one before it was accepted, and the next input after it", async () => {
    const { send, sent, pieces } = open();
    send(`${PIECE}${PIECE}end`);
    send("next");
    await settle();
    expect(pieces()).toEqual([PIECE]);
    sent[0].accept();
    await settle();
    expect(pieces()).toEqual([PIECE, PIECE]);
    sent[1].accept();
    await settle();
    expect(pieces()).toEqual([PIECE, PIECE, "end", "next"]);
  });

  it("does not wait for the answers to what was typed before it", async () => {
    const { send, sent, refused, pieces } = open();
    for (const key of "ls\r") send(key);
    await settle();
    expect(pieces()).toEqual(["l", "s", "\r"]);
    sent[1].refuse(new Error("no"));
    await settle();
    expect(refused).toEqual(["no"]);
  });

  it("is never cut within a character", async () => {
    const { send, sent, pieces } = open();
    send(`x${"😀".repeat(MOST)}`);
    await settle();
    sent[0].accept();
    await settle();
    expect(pieces()).toEqual([`x${"😀".repeat(MOST - 1)}`, "😀"]);
  });
});

describe("a paste that a starting shell cannot take whole", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    closeAllTerminals();
    shell.written.length = 0;
    vi.useRealTimers();
  });

  // It takes input again just before the end of the paste would arrive.
  it.each([
    ["the shell has come up", undefined, 0, "echo "],
    ["its command has been typed", "bun dev", 300, "bun dev\necho "],
  ])("never runs its end, when %s by then", async (_, command, ready, start) => {
    const id = crypto.randomUUID();
    openTerminal({ workspaceId: "w", id, command });
    const colors = { ansi: [], foreground: "", background: "", cursor: "" };
    showTerminal({ id, cols: 80, rows: 24, colors });

    const refused: string[] = [];
    const connection: (() => void)[] = [];
    const send = inputSender(
      (data) =>
        new Promise<void>((arrive) => connection.push(arrive)).then(() =>
          writeTerminal({ id, data })
        ),
      (error) => refused.push(getErrorMessage(error))
    );
    const deliver = async () => {
      connection.shift()!();
      await pass(0);
    };

    send("echo ");
    send(`${PIECE}${PIECE}DONE\r`);
    send("ls\r");
    await pass(0);
    for (let delivered = 0; delivered < 3; delivered++) await deliver();
    expect(refused).toEqual(["This terminal is still starting."]);
    shell.comeUp();
    await pass(ready);
    while (connection.length) await deliver();
    const typed = shell.written.map((text) => text.replaceAll(PIECE, "<a piece>"));
    expect(typed).toEqual([`${start}<a piece>`, "ls\r"]);
    expect(refused).toHaveLength(1);
  });
});
