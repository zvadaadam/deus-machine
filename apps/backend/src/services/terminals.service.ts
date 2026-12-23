/**
 * The terminals: which exist, which workspace each belongs to, and how long each lives.
 *
 * One is added when a window opens it and is gone when a window closes it, its workspace is
 * archived or Deus quits. Nothing else ends it, so its shell runs on while nobody is looking.
 * Its shell starts when a window first shows it, at that window's size.
 */

import {
  terminalOutput,
  type TerminalColors,
  type TerminalInfo,
  type openTerminal as openTerminalOp,
  type showTerminal as showTerminalOp,
  type writeTerminal as writeTerminalOp,
} from "@shared/api/terminal";
import type { InputOf } from "@shared/api/op";
import { getErrorMessage } from "@shared/lib/errors";
import { personShell } from "@shared/lib/person-shell";
import { TERMINAL_INPUT_MAX } from "@shared/terminal";
import { ConflictError, NotFoundError } from "../lib/errors";
import { loadWorkspace } from "../middleware/workspace-loader";
import { openCloudPty } from "./agent/cloud/driver";
import { notifyLocalServerHint } from "./local-servers.service";
import { localProjectEnv, readLocalProjectEnvironment } from "./project-environment.service";
import { openPty, type Pty } from "./pty.service";
import { invalidate } from "./query-engine";
import { openWith } from "./streams";
import { TerminalFeed } from "./terminal-feed";
import { TerminalScreen } from "./terminal-screen";

/** In all workspaces, ended ones included. Each holds its screen in memory. */
export const MAX_TERMINALS = 50;

/** A shell reads its profile before it takes a command. */
const COMMAND_DELAY_MS = 300;

interface Terminal extends TerminalInfo {
  readonly workspaceId: string;
  /** Still to be typed, once, into the first shell that lasts. */
  command?: string;
  /**
   * What was written before the shell could take it. It goes after the command. Undefined once it was
   * more than is kept: a line with a piece missing must not run, so none of it does.
   */
  held?: string;
  shell: "not shown yet" | "starting" | "ended" | Pty;
  /** Set while the shell is up and the command waits: it types both when it fires. */
  typing?: ReturnType<typeof setTimeout>;
  screen: TerminalScreen;
  feed: TerminalFeed;
  /** What the window that last showed it draws with. */
  colors?: TerminalColors;
}

const terminals = new Map<string, Terminal>();

openWith(terminalOutput, ({ id }) => {
  const terminal = terminals.get(id ?? "");
  return terminal ? [terminal.feed.open()] : [];
});

export function listTerminals(workspaceId: string): TerminalInfo[] {
  return inWorkspace(workspaceId).map(({ id, title }) => ({ id, title }));
}

export function openTerminal(input: InputOf<typeof openTerminalOp>): void {
  const { workspaceId, id, title, command } = input;
  const open = terminals.get(id);
  if (open?.workspaceId === workspaceId) return;
  if (open) throw new ConflictError("This terminal belongs to another workspace.");
  const { workspace } = loadWorkspace(workspaceId);
  if (workspace.state === "archived") throw new ConflictError("This workspace is archived.");
  if (!workspace.current_session_id) throw new ConflictError("This workspace has not started yet.");
  if (terminals.size >= MAX_TERMINALS)
    throw new ConflictError(
      `${MAX_TERMINALS} terminals are open, the most Deus keeps. Close one to open another.`
    );

  const terminal: Terminal = {
    id,
    workspaceId,
    title: title ?? nextTitle(workspaceId),
    command,
    held: "",
    shell: "not shown yet",
    screen: newScreen(id, { cols: 80, rows: 24 }),
    feed: new TerminalFeed(
      id,
      () => {
        const { screen } = terminal;
        return { type: "screen", cols: screen.cols, rows: screen.rows, data: screen.restate() };
      },
      workspace.kind === "cloud" ? () => {} : notifyLocalServerHint
    ),
  };
  terminals.set(id, terminal);
  invalidate(["terminals"], { workspaceIds: [workspaceId] });
}

export function showTerminal(input: InputOf<typeof showTerminalOp>): void {
  const { id, cols, rows, colors } = input;
  const terminal = find(id);
  terminal.colors = colors;
  if (cols !== terminal.screen.cols || rows !== terminal.screen.rows) {
    if (typeof terminal.shell === "object") terminal.shell.resize(cols, rows);
    terminal.screen.resize(cols, rows);
    terminal.feed.resized(cols, rows);
  }
  if (terminal.shell === "not shown yet") void start(terminal);
}

export function writeTerminal({ id, data }: InputOf<typeof writeTerminalOp>): void {
  const terminal = find(id);
  const { shell, typing, held } = terminal;
  if (shell === "ended") {
    if (data.includes("\r")) restart(terminal);
  } else if (typeof shell === "object" && !typing) shell.write(data);
  else if (held !== undefined && held.length + data.length <= TERMINAL_INPUT_MAX)
    terminal.held = held + data;
  else {
    terminal.held = undefined;
    throw new ConflictError("This terminal is still starting.");
  }
}

export function closeTerminal(id: string): void {
  const terminal = terminals.get(id);
  if (terminal) close([terminal]);
}

export function closeWorkspaceTerminals(workspaceId: string): void {
  close(inWorkspace(workspaceId));
}

export function closeAllTerminals(): void {
  close([...terminals.values()]);
}

function close(closing: Terminal[]): void {
  for (const { id, shell, typing, feed, screen } of closing) {
    terminals.delete(id);
    clearTimeout(typing);
    feed.close();
    screen.dispose();
    if (typeof shell === "object") shell.kill();
  }
  if (closing.length)
    invalidate(["terminals"], { workspaceIds: closing.map(({ workspaceId }) => workspaceId) });
}

/** Start a shell in a terminal that runs none. */
async function start(terminal: Terminal): Promise<void> {
  terminal.shell = "starting";
  // Each start has its own screen: a shell that ended says nothing on the next one's.
  const { screen } = terminal;
  const isOpen = () => terminals.get(terminal.id) === terminal && terminal.screen === screen;
  const onData = (bytes: Uint8Array) => {
    if (isOpen()) terminal.feed.print(screen.write(bytes));
  };
  const onExit = (reason?: string) => {
    if (isOpen()) end(terminal, reason, "Session ended — press Enter to restart");
  };
  try {
    const { workspace, workspacePath } = loadWorkspace(terminal.workspaceId);
    const env =
      workspace.kind === "cloud"
        ? null
        : await environment(workspacePath, workspace.git_origin_url);
    if (!isOpen()) return;
    const { cols, rows } = screen;
    const shell = env
      ? openPty({
          command: personShell(),
          args: [],
          cwd: workspacePath,
          env,
          cols,
          rows,
          onData,
          onExit: () => onExit(),
        })
      : await openCloudPty(workspace.current_session_id, { cols, rows, onData, onExit });
    // Closed, or the shell ended before this heard that it had started.
    if (!isOpen() || terminal.shell !== "starting") return shell.kill();
    terminal.shell = shell;
    // A window can have resized it while a cloud computer answered.
    if (cols !== screen.cols || rows !== screen.rows) shell.resize(screen.cols, screen.rows);
    const type = () => {
      const { command, held = "" } = terminal;
      terminal.command = terminal.typing = undefined;
      terminal.held = "";
      if (command || held) shell.write(`${command ? `${command}\n` : ""}${held}`);
    };
    if (terminal.command) terminal.typing = setTimeout(type, COMMAND_DELAY_MS);
    else type();
  } catch (error) {
    if (!isOpen()) return;
    const reason = `Failed to start terminal: ${getErrorMessage(error)}`;
    end(terminal, reason, "Press Enter to retry");
  }
}

/** Its shell is gone, or never came. It stays, and says so, until Enter or its tab is closed. */
function end(terminal: Terminal, reason: string | undefined, next: string): void {
  clearTimeout(terminal.typing);
  terminal.typing = undefined;
  terminal.held = "";
  terminal.shell = "ended";
  const why = reason ? `\r\n\x1b[31m${reason}\x1b[0m` : "";
  terminal.feed.print(terminal.screen.print(`${why}\r\n\x1b[90m${next}\x1b[0m\r\n`));
}

/** Enter in an ended terminal: a clean screen and a new shell. */
function restart(terminal: Terminal): void {
  terminal.screen.dispose();
  terminal.screen = newScreen(terminal.id, terminal.screen);
  terminal.feed.redraw();
  void start(terminal);
}

function newScreen(id: string, { cols, rows }: { cols: number; rows: number }): TerminalScreen {
  return new TerminalScreen(
    { cols, rows },
    () => find(id).colors!,
    (text) => {
      const shell = terminals.get(id)?.shell;
      if (typeof shell === "object") shell.write(text);
    }
  );
}

/** A project whose settings cannot be read still gets a shell, to repair them in. */
async function environment(
  workspacePath: string,
  originUrl?: string | null
): Promise<Record<string, string>> {
  const { project } = await readLocalProjectEnvironment(workspacePath, originUrl).catch((error) => {
    console.warn("[terminals] Project defaults unavailable; opening a repair shell", error);
    return { project: null };
  });
  return localProjectEnv(project ?? { version: 1 }, workspacePath) as Record<string, string>;
}

/** "Terminal N", by the lowest number none of the workspace's terminals has. */
function nextTitle(workspaceId: string): string {
  const taken = new Set(inWorkspace(workspaceId).map(({ title }) => title));
  let number = 1;
  while (taken.has(`Terminal ${number}`)) number++;
  return `Terminal ${number}`;
}

const inWorkspace = (workspaceId: string) =>
  [...terminals.values()].filter((terminal) => terminal.workspaceId === workspaceId);

function find(id: string): Terminal {
  const terminal = terminals.get(id);
  if (!terminal) throw new NotFoundError("This terminal is closed.");
  return terminal;
}
