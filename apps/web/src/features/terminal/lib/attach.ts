/**
 * Showing a terminal that lives in the backend: what this window draws of it, and what it leaves
 * to the backend's own terminal (`apps/backend/src/services/terminal-screen.ts`).
 */

import type { Terminal } from "@xterm/xterm";
import type { TerminalOutput } from "@shared/api/terminal";

/**
 * Keep this window from answering what a program asks of its terminal. The backend's terminal
 * answers, once, however many windows show it. Every question xterm would answer is named here.
 */
export function leaveAnswersToBackend({ parser }: Pick<Terminal, "parser">): void {
  const handled = () => true;
  parser.registerCsiHandler({ final: "c" }, handled);
  parser.registerCsiHandler({ prefix: ">", final: "c" }, handled);
  parser.registerCsiHandler({ final: "n" }, handled);
  parser.registerCsiHandler({ prefix: "?", final: "n" }, handled);
  parser.registerCsiHandler({ intermediates: "$", final: "p" }, handled);
  parser.registerCsiHandler({ prefix: "?", intermediates: "$", final: "p" }, handled);
  parser.registerDcsHandler({ intermediates: "$", final: "q" }, handled);
  // These set a colour or ask for one. Setting is this window's to draw.
  const asks = (data: string) => data.split(";").includes("?");
  for (const color of [4, 10, 11, 12]) parser.registerOscHandler(color, asks);
}

/**
 * Hear what the person does in this window, as text for the program. xterm itself tells a program
 * that asks to hear about focus how things stand, as it draws the request: that would come from
 * every window, and again from each that attaches, so it is not passed on.
 */
export function onInput(xterm: Pick<Terminal, "parser" | "onData">, send: (text: string) => void) {
  const FOCUS_REPORTS = 1004;
  let drawing = false;
  xterm.parser.registerCsiHandler({ prefix: "?", final: "h" }, (modes) => {
    if (modes.includes(FOCUS_REPORTS)) {
      drawing = true;
      // It answers before it is done with what it is drawing, and no person can be in between.
      queueMicrotask(() => (drawing = false));
    }
    return false;
  });
  xterm.onData((text) => {
    const isFocusReport = text === "\x1b[I" || text === "\x1b[O";
    if (!(drawing && isFocusReport)) send(text);
  });
}

/**
 * Draws a terminal's output, from the first whole screen on. After `reset` something may have been
 * missed, and it waits for the next one.
 */
export function drawOutput(xterm: Pick<Terminal, "write" | "resize">): {
  draw: (output: TerminalOutput) => void;
  reset: () => void;
} {
  let attached = false;
  // In line with the writes, so that each is drawn at the size it was printed at.
  const resize = (cols: number, rows: number) =>
    xterm.write("", () => {
      xterm.resize(cols, rows);
    });
  return {
    draw: (output) => {
      attached ||= output.type === "screen";
      if (!attached) return;
      if (output.type !== "data") resize(output.cols, output.rows);
      if (output.type !== "size") xterm.write(output.data);
    },
    reset: () => (attached = false),
  };
}
