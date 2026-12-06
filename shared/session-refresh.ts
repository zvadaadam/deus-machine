// shared/session-refresh.ts
// The backend asks the desktop's main process, on its stdout, to refresh the
// Deus Cloud session when Deus Cloud rejects the in-memory token (401).

const SESSION_REFRESH_LINE = "DEUS_SESSION_REFRESH_NEEDED";

/** The stdout line requesting a desktop session refresh. */
export function sessionRefreshLine(): string {
  return SESSION_REFRESH_LINE;
}

/** True when a backend stdout line is a session-refresh request. */
export function isSessionRefreshLine(line: string): boolean {
  return line === SESSION_REFRESH_LINE;
}
