/**
 * Local server discovery types — shared between frontend and backend.
 *
 * Combines OS TCP listener inspection (lsof on macOS, ss on Linux) with
 * lazy one-time HTML metadata probing so any dev server — including dynamic
 * ports outside curated defaults — is discovered quickly without spamming
 * HTTP requests or dropping servers on transient scan glitches.
 */

/**
 * Where this server entry came from.
 * - `os-listener`: discovered from OS listening TCP sockets (lsof / ss) with PID & cwd attribution.
 * - `port-scan`: fallback curated-port HTTP probe when OS socket inspection is unavailable.
 */
export type LocalServerSource = "port-scan" | "os-listener";

/** Last-known reachability. */
export type LocalServerStatus =
  /** Listening and reachable. */
  | "running"
  /** Last probe failed (timeout, ECONNREFUSED, DNS error). */
  | "offline";

/** Background colors extracted from the page's CSS, used to render the SVG preview. */
export interface LocalServerTheme {
  /** CSS color string from `html`/`body` `background-color`. */
  backgroundColor: string;
  /** CSS color string from `html`/`body` `color`. */
  textColor: string;
}

export interface LocalServer {
  /** Canonical URL — always `http://host:port/`. Used as identity. */
  url: string;
  /** Hostname (`localhost`, `127.0.0.1`, etc.). */
  host: string;
  /** Port number. */
  port: number;
  /** `<title>` from the page, falls back to process name or `host:port`. */
  title: string | null;
  /** Theme extracted from the page CSS, null if probe skipped or failed. */
  theme: LocalServerTheme | null;
  /** Inline `data:image/svg+xml;base64,...` synthesized from the theme. */
  previewImageDataUrl: string | null;
  /** Last reachability check. */
  status: LocalServerStatus;
  /** Where the entry came from. */
  source: LocalServerSource;
  /** OS process ID holding the listening socket (when discovered via os-listener). */
  pid?: number;
  /** Process command name (e.g. `node`, `bun`, `python3`, `ruby`). */
  processName?: string;
  /** Working directory of the listening process, when readable. */
  cwd?: string;
  /** Deus workspace ID matched by process cwd, when the server belongs to a workspace. */
  workspaceId?: string;
}

/** Top-level shape returned by the `localServers` query. */
export interface LocalServersSnapshot {
  /** Servers sorted by port ascending. */
  servers: LocalServer[];
  /** Whether a refresh is currently in flight (UI can show a subtle spinner). */
  isLoading: boolean;
  /** Epoch ms of the last completed refresh. */
  refreshedAt: number | null;
}
