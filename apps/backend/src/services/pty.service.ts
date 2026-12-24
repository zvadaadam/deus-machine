/**
 * A pseudo-terminal on this computer, driven the same way on both engines the backend runs on:
 * Bun's own terminal in the packaged app's deus-runtime, node-pty under Node (`bun run dev`, the
 * tests, the npm CLI). node-pty cannot read its terminal under Bun, and Bun's has no Node twin.
 */

import type * as NodePty from "node-pty";
import { createRequire } from "node:module";

/**
 * A terminal process, on this computer or a cloud one. It can be gone before `onExit` says so, and
 * what is asked of it then does nothing: none of these ever throws.
 */
export interface Pty {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  /** SIGHUP, as node-pty sends: an interactive shell ignores SIGTERM. */
  kill(): void;
}

export interface PtySpec {
  command: string;
  args: string[];
  cols: number;
  rows: number;
  cwd: string;
  env: Record<string, string>;
  onData(bytes: Uint8Array): void;
  /** The process ended; node-pty reports a signal too, Bun's terminal only the code. */
  onExit(exitCode: number | null): void;
}

export function openPty(spec: PtySpec): Pty {
  const { command, args, cols, rows, cwd, env } = spec;
  if (process.versions.bun) {
    const proc = Bun.spawn([command, ...args], {
      cwd,
      // Bun's `name` does not export TERM, as node-pty's does.
      env: { ...env, TERM: "xterm-256color" },
      terminal: { cols, rows, name: "xterm-256color", data: (_t, bytes) => spec.onData(bytes) },
    });
    void proc.exited.then((code) => {
      proc.terminal?.close();
      spec.onExit(code);
    });
    return {
      write: (data) => unlessGone(() => proc.terminal?.write(data)),
      resize: (c, r) => unlessGone(() => proc.terminal?.resize(c, r)),
      kill: () => unlessGone(() => proc.kill("SIGHUP")),
    };
  }
  const pty = (createRequire(import.meta.url)("node-pty") as typeof NodePty).spawn(command, args, {
    name: "xterm-256color",
    cols,
    rows,
    cwd,
    env,
  });
  pty.onData((data) => spec.onData(Buffer.from(data)));
  pty.onExit(({ exitCode }) => spec.onExit(exitCode));
  return {
    write: (data) => unlessGone(() => pty.write(data)),
    resize: (c, r) => unlessGone(() => pty.resize(c, r)),
    kill: () => unlessGone(() => pty.kill()),
  };
}

function unlessGone(act: () => void): void {
  try {
    act();
  } catch {
    // Both engines throw once the terminal is closed, and neither says beforehand that it is.
  }
}
