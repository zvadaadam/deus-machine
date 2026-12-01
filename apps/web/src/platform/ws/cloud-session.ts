/**
 * The browser's own Deus account session (the `deus-web` sign-in). A leaf
 * module: device grants are scoped by its account, and both the relay and
 * web-direct transports read it.
 *
 * Stored in `localStorage` so signing in persists across new tabs and reloads
 * and synchronizes sign-in/sign-out via the `storage` event. Legacy tabs or
 * tests that populated `sessionStorage` are still read as a fallback.
 */
export const CLOUD_SESSION_KEY = "deus_cloud_session";

export interface RelayAccount {
  /** The session's `sub`, read unverified: it scopes local state; Deus Cloud verifies it. */
  accountId: string;
  bearer: string;
}

/** Read the stored Deus Cloud bearer (localStorage primary, sessionStorage fallback). */
export function readCloudSessionBearer(): string | null {
  try {
    const persisted = localStorage.getItem(CLOUD_SESSION_KEY);
    if (persisted) return persisted;
  } catch {
    /* localStorage unavailable — fall through */
  }
  try {
    return sessionStorage.getItem(CLOUD_SESSION_KEY);
  } catch {
    return null;
  }
}

/** Persist the Deus Cloud bearer in localStorage so it survives new tabs and reloads. */
export function writeCloudSessionBearer(bearer: string): void {
  try {
    localStorage.setItem(CLOUD_SESSION_KEY, bearer);
  } catch {
    // Clear any older localStorage bearer before falling back to sessionStorage,
    // since readCloudSessionBearer checks localStorage first.
    try {
      localStorage.removeItem(CLOUD_SESSION_KEY);
    } catch {
      /* ignore */
    }
    // Fallback to sessionStorage if localStorage is blocked (e.g. strict privacy mode).
    try {
      sessionStorage.setItem(CLOUD_SESSION_KEY, bearer);
      return;
    } catch {
      return;
    }
  }
  try {
    sessionStorage.removeItem(CLOUD_SESSION_KEY);
  } catch {
    /* ignore */
  }
}

/** Remove the Deus Cloud bearer from both localStorage and legacy sessionStorage. */
export function clearCloudSessionBearer(): void {
  try {
    localStorage.removeItem(CLOUD_SESSION_KEY);
  } catch {
    /* ignore */
  }
  try {
    sessionStorage.removeItem(CLOUD_SESSION_KEY);
  } catch {
    /* ignore */
  }
}

export function cloudSessionClaims(bearer: string | null): { sub: string; exp?: unknown } | null {
  if (!bearer) return null;
  try {
    const payload = bearer.split(".")[1] ?? "";
    const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
    return typeof claims?.sub === "string" && claims.sub ? claims : null;
  } catch {
    return null;
  }
}

/** The signed-in account, or null. An expired session reads as signed out. */
export function readRelayAccount(): RelayAccount | null {
  const bearer = readCloudSessionBearer();
  if (!bearer) return null;
  const payload = cloudSessionClaims(bearer);
  if (!payload) return null;
  if (typeof payload.exp === "number" && payload.exp * 1000 <= Date.now()) return null;
  return { accountId: payload.sub, bearer };
}
