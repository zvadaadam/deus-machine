/** The limits of a terminal that the backend and a window must agree on. */

/** The largest terminal. A window in a larger pane asks for this much. */
export const TERMINAL_MAX = { cols: 500, rows: 200 } as const;

/** Lines kept above the screen, by the backend and by a window. */
export const TERMINAL_SCROLLBACK = 1_000;

/** The longest text one `writeTerminal` carries, and the most kept for a shell that is starting. */
export const TERMINAL_INPUT_MAX = 64 * 1024;
