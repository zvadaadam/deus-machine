import headless from "@xterm/headless";
import { describe, expect, it } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { drawOutput, leaveAnswersToBackend } from "@/features/terminal/lib/attach";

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

describe("a terminal's output", () => {
  it("is drawn from the first whole screen on", async () => {
    const { term, write, line } = openWindow();
    const draw = drawOutput(term);
    draw({ type: "data", data: "part of something" });
    draw({ type: "size", cols: 10, rows: 3 });
    draw({ type: "screen", cols: 20, rows: 5, data: "\x1bcwhole" });
    draw({ type: "data", data: " and more" });
    await write("");
    expect(line(0)).toBe("whole and more");
  });

  it("is replaced by a later screen", async () => {
    const { term, write, line } = openWindow();
    const draw = drawOutput(term);
    draw({ type: "screen", cols: 20, rows: 5, data: "\x1bcone\r\ntwo" });
    draw({ type: "screen", cols: 20, rows: 5, data: "\x1bcthree" });
    await write("");
    expect([line(0), line(1)]).toEqual(["three", ""]);
  });

  it("is drawn at the size it was printed at", async () => {
    const { term, write, line } = openWindow();
    const draw = drawOutput(term);
    // Ten characters fill a line of ten: were the size applied early or late, they would not wrap so.
    draw({ type: "screen", cols: 10, rows: 5, data: "\x1bc0123456789ab\r\n" });
    draw({ type: "size", cols: 15, rows: 4 });
    draw({ type: "data", data: "\x1b[3;1H0123456789abcdefg" });
    await write("");
    expect([term.cols, term.rows]).toEqual([15, 4]);
    expect([line(2), line(3)]).toEqual(["0123456789abcde", "fg"]);
  });
});
