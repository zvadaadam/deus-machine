/**
 * One of the backend's terminals on screen. The terminal runs whether or not this is mounted:
 * mounting draws it as it stands, and says at what size and in which colours it is shown.
 */

import { useEffect, useRef } from "react";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { toast } from "sonner";
import { api } from "@shared/api";
import { getErrorMessage } from "@shared/lib/errors";
import { TERMINAL_INPUT_PIECE, TERMINAL_MAX, TERMINAL_SCROLLBACK } from "@shared/terminal";
import { useRuntimeClient } from "@/platform/ws/useRuntimeClient";
import { drawOutput, leaveAnswersToBackend, onInput } from "../lib/attach";
import "@xterm/xterm/css/xterm.css";
import "./Terminal.css";

/** The pane slides open: at the widths it passes through, the terminal would lose its lines. */
const SETTLE_MS = 100;

/** Input in pieces the backend takes, never cutting a character in two. */
const PIECES = new RegExp(`[^]{1,${TERMINAL_INPUT_PIECE}}`, "gu");

// Tuned for light and dark backgrounds
const lightTheme = {
  cursor: "#4a4e58",
  black: "#3c3f4a",
  red: "#c4302b",
  green: "#168730",
  yellow: "#9d7a00",
  blue: "#1a6fb5",
  magenta: "#a43faa",
  cyan: "#0e8a8a",
  white: "#f0f0f2",
  brightBlack: "#6e7180",
  brightRed: "#e05252",
  brightGreen: "#1fa83e",
  brightYellow: "#b89500",
  brightBlue: "#2b8bd6",
  brightMagenta: "#c05ec7",
  brightCyan: "#12a5a5",
  brightWhite: "#fafafa",
};

const darkTheme = {
  cursor: "#d4d4d4",
  black: "#000000",
  red: "#cd3131",
  green: "#0dbc79",
  yellow: "#e5e510",
  blue: "#2472c8",
  magenta: "#bc3fbc",
  cyan: "#11a8cd",
  white: "#e5e5e5",
  brightBlack: "#666666",
  brightRed: "#f14c4c",
  brightGreen: "#23d18b",
  brightYellow: "#f5f543",
  brightBlue: "#3b8eea",
  brightMagenta: "#d670d6",
  brightCyan: "#29b8db",
  brightWhite: "#e5e5e5",
};

/** Any CSS colour as #rrggbb, by painting it: the canvas gives newer notations back as written. */
function cssToHex(color: string): string {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, 1, 1);
  const [red, green, blue] = ctx.getImageData(0, 0, 1, 1).data;
  return `#${[red, green, blue].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

/** The app's colours, so that the terminal blends with the pane around it. */
function terminalTheme() {
  const styles = getComputedStyle(document.documentElement);
  return {
    ...(document.documentElement.classList.contains("dark") ? darkTheme : lightTheme),
    background: cssToHex(styles.getPropertyValue("--muted")),
    foreground: cssToHex(styles.getPropertyValue("--foreground")),
  };
}

export function Terminal({ id }: { id: string }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const runtime = useRuntimeClient();

  useEffect(() => {
    const container = containerRef.current!;
    const theme = terminalTheme();
    const xterm = new XTerm({
      cursorBlink: true,
      fontSize: 11,
      fontFamily:
        getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim() ||
        'ui-monospace, "SFMono-Regular", "SF Mono", Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
      letterSpacing: 0,
      scrollback: TERMINAL_SCROLLBACK,
      theme,
      allowProposedApi: true,
    });
    leaveAnswersToBackend(xterm);
    const fit = new FitAddon();
    xterm.loadAddon(fit);
    xterm.loadAddon(new WebLinksAddon());
    xterm.open(container);

    // The last window to say so sets the size. One that says it only when its own pane changes,
    // or when the person comes to it, never answers another window's size with its own.
    let settling: ReturnType<typeof setTimeout> | undefined;
    const show = () => {
      clearTimeout(settling);
      settling = setTimeout(() => {
        const size = container.offsetWidth && container.offsetHeight && fit.proposeDimensions();
        if (!size || document.hidden) return;
        const { foreground, background, cursor, ...ansi } = theme;
        const colors = { ansi: Object.values(ansi), foreground, background, cursor };
        const cols = Math.min(size.cols, TERMINAL_MAX.cols);
        const rows = Math.min(size.rows, TERMINAL_MAX.rows);
        // Refused only when it was just closed, and then its tab goes too.
        runtime.call(api.showTerminal, { id, cols, rows, colors }).catch(() => {});
      }, SETTLE_MS);
    };
    const resizeObserver = new ResizeObserver(show);
    resizeObserver.observe(container);
    document.addEventListener("visibilitychange", show);
    container.addEventListener("focusin", show);

    const { draw, reset } = drawOutput(xterm);
    const unfollow = runtime.follow(api.terminalOutput, { id }, draw, {
      onReset: reset,
      onSubscribed: show,
    });
    onInput(xterm, (input) => {
      for (const data of input.match(PIECES) ?? [])
        runtime
          .call(api.writeTerminal, { id, data })
          .catch((error) => toast.error(getErrorMessage(error), { id }));
    });

    return () => {
      clearTimeout(settling);
      resizeObserver.disconnect();
      document.removeEventListener("visibilitychange", show);
      container.removeEventListener("focusin", show);
      unfollow();
      xterm.dispose();
    };
  }, [id, runtime]);

  return (
    <div className="terminal-container">
      <div ref={containerRef} className="terminal" />
    </div>
  );
}
