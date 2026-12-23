/**
 * Terminals. The backend owns which exist and what each shows; a window lists a workspace's
 * terminals, attaches to one, and types into it.
 */

import { z } from "zod";
import { TERMINAL_INPUT_MAX, TERMINAL_MAX } from "../terminal";
import { live, out, write } from "./op";
import { stream } from "./stream";

const workspaceId = z.string().min(1);
/** Chosen by the window that opens the terminal, which then knows the tab the list brings it. */
const id = z.string().min(1);
const color = z.string().regex(/^#[0-9a-f]{6}$/i);

export interface TerminalInfo {
  id: string;
  title: string;
}

/** A workspace's terminals, oldest first. One that ended is listed until it is closed. */
export const terminals = live({
  name: "terminals",
  input: z.object({ workspaceId }),
  output: out<TerminalInfo[]>(),
});

/**
 * Add a terminal to a workspace. Its shell starts when a window first shows it. An id that is
 * already open in this workspace changes nothing.
 */
export const openTerminal = write({
  name: "openTerminal",
  input: z.object({
    workspaceId,
    id,
    /** Numbered ("Terminal 2") when absent. */
    title: z.string().min(1).optional(),
    /** Typed once, after the first shell that starts. */
    command: z.string().min(1).optional(),
  }),
  output: out<void>(),
});

/** What a window draws with, so the terminal can tell a program that asks. */
const terminalColors = z.object({
  /** The sixteen terminal colours, black to bright white. */
  ansi: z.array(color).length(16),
  foreground: color,
  background: color,
  cursor: color,
});
export type TerminalColors = z.infer<typeof terminalColors>;

/** A window is showing this terminal at this size. The window that said so last sets the size. */
export const showTerminal = write({
  name: "showTerminal",
  input: z.object({
    id,
    /** xterm draws no terminal narrower than two columns. */
    cols: z.number().int().min(2).max(TERMINAL_MAX.cols),
    rows: z.number().int().min(1).max(TERMINAL_MAX.rows),
    colors: terminalColors,
  }),
  output: out<void>(),
});

/** Type into a terminal. Enter in one that ended starts it again. */
export const writeTerminal = write({
  name: "writeTerminal",
  input: z.object({ id, data: z.string().max(TERMINAL_INPUT_MAX) }),
  output: out<void>(),
});

/** Close a terminal and end its process. One that is already gone is not an error. */
export const closeTerminal = write({
  name: "closeTerminal",
  input: z.object({ id }),
  output: out<void>(),
});

export type TerminalOutput =
  /** The terminal as it stands, replacing everything before it. The first event a follower draws. */
  | { type: "screen"; cols: number; rows: number; data: string }
  /** What it printed next. It never ends inside a character's bytes or an escape sequence. */
  | { type: "data"; data: string }
  | { type: "size"; cols: number; rows: number };

export const terminalOutput = stream({
  name: "terminalOutput",
  scope: z.object({ id }),
  event: out<TerminalOutput>(),
});
