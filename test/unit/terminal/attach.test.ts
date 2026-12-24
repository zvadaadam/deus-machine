import headless from "@xterm/headless";
import { describe, expect, it, vi } from "vitest";
import { Terminal } from "@xterm/xterm";
import { drawOutput, leaveAnswersToBackend, onInput } from "@/features/terminal/lib/attach";

/** The window's own parser, without a page to draw on. */
function openWindow() {
  const term = new headless.Terminal({ cols: 20, rows: 5, allowProposedApi: true });
  const said: string[] = [];
  term.onData((data) => said.push(data));
  return {
    term: term as unknown as Terminal,
    said,
    write: (text: string) => new Promise<void>((resolve) => term.write(text, resolve)),
    line: (y: number) => term.buffer.active.getLine(y)?.translateToString(true),
  };
}

describe("what a program asks of its terminal", () => {
  // Everything `terminal-screen.test.ts` has the backend answer.
  const questions = [
    "\x1b[c",
    "\x1b[0c",
    "\x1b[>c",
    "\x1b[5n",
    "\x1b[6n",
    "\x1b[?6n",
    "\x1b[?25$p",
    "\x1b[4$p",
    "\x1bP$q q\x1b\\",
    "\x1bP$qm\x1b\\",
    "\x1b]10;?\x07",
    "\x1b]11;?\x1b\\",
    "\x1b]12;?\x07",
    "\x1b]4;1;?;2;?\x07",
  ];

  it("is not answered by a window", async () => {
    const { term, said, write } = openWindow();
    leaveAnswersToBackend(term);
    for (const question of questions) await write(question);
    expect(said).toEqual([]);
  });

  it("would be, by a window that did not leave it to the backend", async () => {
    const { said, write } = openWindow();
    await write(questions.slice(0, 10).join(""));
    expect(said).toHaveLength(10);
  });

  it("is told apart from setting a colour, which the window draws", async () => {
    const { term, write } = openWindow();
    leaveAnswersToBackend(term);
    const { _core } = term as unknown as {
      _core: { _inputHandler: { onColor(listener: (event: unknown) => void): void } };
    };
    const colors: unknown[] = [];
    _core._inputHandler.onColor((event) => colors.push(event));
    await write("\x1b]11;#102030\x07\x1b]4;1;#405060\x07\x1b]11;?\x07");
    expect(colors).toEqual([
      [{ type: 1, index: 257, color: [0x10, 0x20, 0x30] }],
      [{ type: 1, index: 1, color: [0x40, 0x50, 0x60] }],
    ]);
  });
});

describe("what this window sends the program", () => {
  /** xterm as the browser has it, which reports focus. It parses without a page. */
  function openBrowserWindow() {
    const term = new Terminal({ allowProposedApi: true });
    const sent: string[] = [];
    leaveAnswersToBackend(term);
    onInput(term, (text) => sent.push(text));
    return {
      term,
      sent,
      write: (text: string) => new Promise<void>((resolve) => term.write(text, resolve)),
    };
  }

  it("is no report about focus when the program asks for them, or a window attaches", async () => {
    const plain = new Terminal({ allowProposedApi: true });
    const reports: string[] = [];
    plain.onData((data) => reports.push(data));
    await new Promise<void>((resolve) => plain.write("\x1b[?1004h", resolve));
    expect(reports).toEqual(["\x1b[O"]);

    const { sent, write } = openBrowserWindow();
    await write("\x1b[?1004h");
    await write("\x1bc\x1b[?1049;1004;2004h$ ");
    expect(sent).toEqual([]);
  });

  it("is what is typed, and a change of focus after that", async () => {
    const { term, sent, write } = openBrowserWindow();
    term.write("\x1b[?1004h", () => term.input("ls\r"));
    await write("");
    // What xterm says when its text field gains or loses the focus.
    const { coreService } = (term as unknown as { _core: Core })._core;
    coreService.triggerDataEvent("\x1b[I");
    expect(sent).toEqual(["ls\r", "\x1b[I"]);
  });
  interface Core {
    coreService: { triggerDataEvent(data: string): void };
  }
});

describe("a terminal's output", () => {
  /** What reaches the window's terminal, in order. */
  function watch() {
    const said: string[] = [];
    const output = drawOutput({
      write: (data, done) => {
        if (data) said.push(String(data));
        done?.();
      },
      resize: (cols, rows) => said.push(`${cols}x${rows}`),
    });
    return { said, ...output };
  }

  it("is drawn from the first whole screen on", () => {
    const { said, draw } = watch();
    draw({ type: "data", data: "part of something" });
    draw({ type: "size", cols: 10, rows: 3 });
    expect(said).toEqual([]);
    draw({ type: "screen", cols: 20, rows: 5, data: "whole" });
    draw({ type: "data", data: " and more" });
    expect(said).toEqual(["20x5", "whole", " and more"]);
  });

  it("waits for the next screen once something may have been missed", () => {
    const { said, draw, reset } = watch();
    draw({ type: "screen", cols: 20, rows: 5, data: "one" });
    reset();
    draw({ type: "data", data: " two" });
    draw({ type: "screen", cols: 20, rows: 5, data: "one two" });
    draw({ type: "data", data: " three" });
    expect(said).toEqual(["20x5", "one", "20x5", "one two", " three"]);
  });

  it("is replaced by a later screen", async () => {
    const { term, write, line } = openWindow();
    const { draw } = drawOutput(term);
    draw({ type: "screen", cols: 20, rows: 5, data: "\x1bcone\r\ntwo" });
    draw({ type: "screen", cols: 20, rows: 5, data: "\x1bcthree" });
    await write("");
    expect([line(0), line(1)]).toEqual(["three", ""]);
  });

  it("is drawn at the size it was printed at", async () => {
    const { term, write, line } = openWindow();
    const { draw } = drawOutput(term);
    // Nothing is drawn before all three are written, so a size applied out of line shows.
    draw({ type: "screen", cols: 10, rows: 5, data: "\x1bc0123456789ab\x1b[1;1H" });
    draw({ type: "data", data: "\x1b[2;1H0123456789" });
    const wrapped = vi.fn(() => [line(0), line(1)]);
    term.write("", wrapped);
    draw({ type: "size", cols: 15, rows: 4 });
    draw({ type: "data", data: "\x1b[3;1H0123456789abcdefg" });
    await write("");
    expect(wrapped).toHaveReturnedWith(["0123456789", "0123456789"]);
    expect([term.cols, term.rows]).toEqual([15, 4]);
    expect([line(2), line(3)]).toEqual(["0123456789abcde", "fg"]);
  });
});
