import { app, BrowserWindow, ipcMain, Notification, shell } from "electron";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { DeusCloudAuthResult, DeusCloudSessionStatus } from "../../../shared/types";
import { getCloudCredentialsStatus } from "./cloud-credentials";
import { logMainProcess } from "./startup-diagnostics";
import {
  decryptSecret,
  encryptSecret,
  readJsonFile,
  removeFile,
  userDataFilePath,
  isSafeStorageAvailable,
  writeJsonFile,
} from "./safe-storage-file";
import {
  getPlatformKeyError,
  provisionAfterLogin,
  retryDeviceKeyProvisioning,
  revokeDeviceKeys,
} from "./deus-cloud-provision";
import {
  buildDesktopLoginUrl,
  createDesktopPkcePair,
  createDesktopState,
  DEUS_CLOUD_DESKTOP_CALLBACK_PATH,
  type DesktopAuthConfig,
  type DesktopAuthCallback,
  parseDesktopAuthCallbackUrl,
  resolveDesktopRedirectUri,
  resolveDeusCloudUrl,
} from "./deus-cloud-auth-contract";

const SESSION_FILE_NAME = "deus-cloud-session.json";
const SESSION_FILE_VERSION = 1;
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;

interface StoredDeusCloudSession {
  version: typeof SESSION_FILE_VERSION;
  accountId: string;
  /** Human identity from deus-cloud /me — the account id alone reads as a
   *  database row, not as "you". Optional: a /me failure must never block
   *  a sign-in that otherwise succeeded. */
  accountName?: string;
  accountEmail?: string;
  tokenType: "Bearer";
  expiresAt: string;
  encryptedSessionToken: string;
  /** WorkOS refresh token (rotating), encrypted like the session itself.
   *  Absent for sessions stored before refresh existed — those simply expire
   *  the old way and the user signs in once more. */
  encryptedRefreshToken?: string;
  cloudUrl: string;
  createdAt: string;
}

interface DesktopExchangeResponse {
  session_token?: string;
  token_type?: string;
  expires_in_seconds?: number;
  account_id?: string;
  refresh_token?: string;
}

interface DesktopAuthConfigResponse {
  authorization_endpoint?: string;
  client_id?: string;
  provider?: string;
  redirect_uri?: string;
}

interface PendingLogin {
  generation: number;
  state: string;
  verifier: string;
  cloudUrl: string;
  loginUrl: string | null;
  closeCallbackServer: () => Promise<void>;
  timeout: NodeJS.Timeout;
  resolve: (value: DeusCloudAuthResult) => void;
  reject: (error: Error) => void;
}

interface DesktopCallbackServer {
  redirectUri: string;
  waitForCallback: Promise<DesktopAuthCallback>;
  close: () => Promise<void>;
}

let pendingLogin: PendingLogin | null = null;
let loginStartInProgress = false;
let loginGeneration = 0;
/**
 * Bumped ONLY when the active stored session itself changes (committed, cleared,
 * signed out, or revoked) — NOT when a pending replacement login is cancelled.
 * Refresh reads/writes and timers compare this so cancelling a replacement login
 * never discards an in-flight rotated refresh token for the active session.
 */
let sessionGeneration = 0;

/**
 * Bumped by every sign-out and by a session the server revoked. Work started for a session (a key mint at startup, at
 * sign-in, by Retry) compares it before keeping anything: a change means the
 * session it was started for is gone.
 */
export function currentLoginGeneration(): number {
  return loginGeneration;
}

/** End the current session's generation without a sign-out (the server revoked it). */
export function endLoginGeneration(): void {
  loginGeneration += 1;
  sessionGeneration += 1;
}

function parseTimestamp(value: string): number | null {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function cloudEndpointUrl(cloudUrl: string, path: string): URL {
  const url = new URL(cloudUrl);
  const basePath = url.pathname.replace(/\/+$/u, "");
  const endpointPath = path.startsWith("/") ? path : `/${path}`;
  url.pathname = `${basePath}${endpointPath}`;
  url.search = "";
  url.hash = "";
  return url;
}

function getSessionFilePath(): string {
  return userDataFilePath(SESSION_FILE_NAME);
}

function toPublicStatus(
  stored: StoredDeusCloudSession | null,
  cloudUrl = resolveDeusCloudUrl()
): DeusCloudSessionStatus {
  if (!stored) {
    return {
      signedIn: false,
      accountId: null,
      expiresAt: null,
      tokenType: null,
      cloudUrl,
      hasPlatformKey: false,
      platformOrgIds: [],
    };
  }

  return {
    signedIn: true,
    accountId: stored.accountId,
    accountName: stored.accountName ?? null,
    accountEmail: stored.accountEmail ?? null,
    expiresAt: stored.expiresAt,
    tokenType: stored.tokenType,
    cloudUrl: stored.cloudUrl,
    hasPlatformKey: false,
    platformOrgIds: [],
    platformKeyError: getPlatformKeyError(),
  };
}

/** Overlay device-key presence onto a session status (never the value). */
async function enrichWithCredentialStatus(
  status: DeusCloudSessionStatus
): Promise<DeusCloudSessionStatus> {
  const creds = await getCloudCredentialsStatus().catch(() => null);
  return {
    ...status,
    hasPlatformKey: creds?.hasPlatformKey ?? false,
    platformOrgIds: creds?.platformOrgIds ?? [],
    ...(creds?.vaultLocked ? { vaultLocked: true } : {}),
  };
}

/** Bring the Deus window to the front (post-sign-in or notification click). */
function focusMainWindow(): void {
  try {
    app.focus?.({ steal: true });
    const [win] = BrowserWindow.getAllWindows();
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  } catch {
    // Focus is a courtesy; never let it break a completed sign-in or notification click.
  }
}

/**
 * The loopback page the browser lands on after WorkOS redirects back. It is
 * the last thing a user sees during sign-in, and a bare Times New Roman
 * sentence on 127.0.0.1 reads like something broke. Self-contained (no
 * network, no assets — this server dies seconds later) and dark-first, since
 * it is only ever shown for a moment before focus returns to the app.
 */
function respondHtml(res: ServerResponse, status: number, message: string, ok = false): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  const mark = ok
    ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`
    : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 8v5"/><path d="M12 16h.01"/><circle cx="12" cy="12" r="9"/></svg>`;
  res.end(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Deus</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  :root { color-scheme: dark light; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    background: #0a0a0a; color: #fafafa;
    font: 400 15px/1.5 ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .card { text-align: center; padding: 40px 32px; max-width: 380px; }
  .badge {
    width: 48px; height: 48px; margin: 0 auto 20px; border-radius: 14px;
    display: flex; align-items: center; justify-content: center;
    background: ${ok ? "rgba(52,199,89,.12)" : "rgba(255,255,255,.06)"};
    color: ${ok ? "#34c759" : "rgba(250,250,250,.55)"};
  }
  .badge svg { width: 24px; height: 24px; }
  h1 { margin: 0 0 8px; font-size: 17px; font-weight: 600; letter-spacing: -0.01em; }
  p { margin: 0; font-size: 14px; color: rgba(250,250,250,.5); }
  @media (prefers-color-scheme: light) {
    body { background: #fafafa; color: #0a0a0a; }
    p { color: rgba(10,10,10,.5); }
  }
</style></head>
<body><div class="card">
  <div class="badge">${mark}</div>
  <h1>${message}</h1>
  <p>You can close this tab and return to Deus.</p>
</div>
<script>
  // Best-effort: only works for script-opened windows, so the copy above
  // never depends on it.
  setTimeout(() => { try { window.close(); } catch (_) {} }, 1200);
</script>
</body></html>`);
}

async function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}

async function createDesktopCallbackServer(expectedState: string): Promise<DesktopCallbackServer> {
  let settled = false;
  let resolveCallback: (callback: DesktopAuthCallback) => void = () => {};
  let rejectCallback: (error: Error) => void = () => {};

  const waitForCallback = new Promise<DesktopAuthCallback>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });

  const server = createServer((req, res) => {
    const requestUrl = new URL(req.url ?? "/", `http://127.0.0.1`);
    if (requestUrl.pathname !== DEUS_CLOUD_DESKTOP_CALLBACK_PATH) {
      respondHtml(res, 404, "Not Found");
      return;
    }

    if (settled) {
      respondHtml(res, 409, "This sign-in link was already used");
      return;
    }

    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Desktop callback server is unavailable");
      }

      const callback = parseDesktopAuthCallbackUrl(
        `http://127.0.0.1:${address.port}${requestUrl.pathname}${requestUrl.search}`
      );
      if (callback.state !== expectedState) {
        throw new Error("Deus Cloud sign-in state did not match");
      }

      settled = true;
      // Deliberately NOT "Signed in": the code-for-session exchange has not
      // run yet, and it can still fail. Claiming success here left the
      // browser saying one thing and the app showing another.
      respondHtml(res, 200, "Finishing sign-in — you can close this tab", true);
      // Pull the app forward: the user's attention is in the browser, and
      // window.close() only works for script-opened tabs, so without this
      // they are left looking at a success page wondering what happens next.
      focusMainWindow();
      resolveCallback(callback);
    } catch (error) {
      settled = true;
      respondHtml(res, 400, "Sign-in failed");
      rejectCallback(error instanceof Error ? error : new Error("Deus Cloud sign-in failed"));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    await closeServer(server);
    throw new Error("Could not start desktop callback server");
  }

  return {
    redirectUri: `http://127.0.0.1:${(address as AddressInfo).port}${DEUS_CLOUD_DESKTOP_CALLBACK_PATH}`,
    waitForCallback,
    close: async () => {
      if (!settled) {
        settled = true;
        rejectCallback(new Error("Deus Cloud sign-in was cancelled"));
      }
      await closeServer(server);
    },
  };
}

/** Renew this far ahead of expiry, so a session is never used near its edge. */
const SESSION_REFRESH_WINDOW_MS = 6 * 60 * 60 * 1000;

/** Read + structurally validate the file. Expiry is NOT judged here: an
 *  expired session with a refresh token is still renewable. */
async function readSessionFile(): Promise<StoredDeusCloudSession | null> {
  try {
    const parsed =
      (await readJsonFile<Partial<StoredDeusCloudSession>>(getSessionFilePath())) ?? {};
    if (
      parsed.version !== SESSION_FILE_VERSION ||
      typeof parsed.accountId !== "string" ||
      parsed.tokenType !== "Bearer" ||
      typeof parsed.expiresAt !== "string" ||
      typeof parsed.encryptedSessionToken !== "string" ||
      typeof parsed.cloudUrl !== "string" ||
      typeof parsed.createdAt !== "string"
    ) {
      return null;
    }
    // A locked keyring throws BEFORE decryption is attempted, so it proves
    // nothing about the ciphertext. Discarding the session there would sign
    // the user out over a condition that clears on its own.
    if (!isSafeStorageAvailable()) return null;
    try {
      decryptSessionToken(parsed.encryptedSessionToken);
    } catch {
      logMainProcess(
        "[deus-cloud] failed to decrypt stored session token; clearing corrupt session"
      );
      await clearStoredSession();
      return null;
    }
    return parsed as StoredDeusCloudSession;
  } catch {
    return null;
  }
}

/** In-flight refresh, so concurrent callers share one round-trip (and one
 *  use of the rotating token — WorkOS invalidates it on first use). */
let refreshInFlight: Promise<StoredDeusCloudSession | null> | null = null;
/** Set for the duration of sign-out; see the guard in refreshStoredSession. */
let signOutInProgress = false;
/**
 * Non-zero while an explicit user-initiated `signOutDeusCloud()` is running
 * (including its initial token read before `signOutInProgress` goes up), so an
 * expired/401 session discovered during Sign Out never triggers a background
 * "session expired" desktop notification.
 */
let explicitSignOutDepth = 0;
/**
 * Floor on how often a NON-expired session may be renewed.
 *
 * The window below is absolute, so any token whose own lifetime is shorter
 * than it is permanently "near expiry" — every single session read would
 * then make a network round-trip, and every settings render would block on
 * one. Production issues 24h tokens today, but a server-side tightening to,
 * say, 4h must not turn into a refresh storm.
 */
const SESSION_REFRESH_MIN_INTERVAL_MS = 60 * 1000;
let lastRefreshAt = 0;

function withinRefreshFloor(now: number): boolean {
  return now >= lastRefreshAt && now - lastRefreshAt < SESSION_REFRESH_MIN_INTERVAL_MS;
}

/** Proactive background refresh state: renews the 24h WorkOS JWT before expiry
 *  so a continuously running Mac never holds an expired token in backend memory. */
const REFRESH_RETRY_BASE_MS = 60 * 1000;
const REFRESH_RETRY_MAX_MS = 30 * 60 * 1000;
const MAX_REFRESH_TIMER_DELAY_MS = 24 * 60 * 60 * 1000;
let refreshSchedulerActive = false;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let refreshRetryAttempt = 0;

function clearRefreshTimer(): void {
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
}

function computeRefreshDelayMs(
  stored: StoredDeusCloudSession,
  now: number,
  justIssued: boolean
): number | null {
  if (!stored.encryptedRefreshToken) return null;
  const expiresAt = parseTimestamp(stored.expiresAt);
  if (!expiresAt) return 0;
  const remaining = expiresAt - now;
  if (remaining <= 0) return 0;
  if (remaining > SESSION_REFRESH_WINDOW_MS) {
    return Math.min(remaining - SESSION_REFRESH_WINDOW_MS, MAX_REFRESH_TIMER_DELAY_MS);
  }
  if (justIssued) {
    // Short-lived token (<= 6h): renew at 75% of its lifetime, never tighter than the 60s floor.
    return Math.max(SESSION_REFRESH_MIN_INTERVAL_MS, Math.floor(remaining * 0.75));
  }
  return withinRefreshFloor(now)
    ? Math.max(0, SESSION_REFRESH_MIN_INTERVAL_MS - (now - lastRefreshAt))
    : 0;
}

function armRefreshTimer(delayMs: number): void {
  clearRefreshTimer();
  if (!refreshSchedulerActive || signOutInProgress) return;
  const generation = sessionGeneration;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    void runScheduledSessionRefresh(generation);
  }, delayMs);
  refreshTimer.unref?.();
}

function scheduleRefreshForSession(
  stored: StoredDeusCloudSession | null,
  options: { justIssued?: boolean } = {}
): void {
  clearRefreshTimer();
  if (!refreshSchedulerActive || !stored || signOutInProgress) return;
  const delay = computeRefreshDelayMs(stored, Date.now(), options.justIssued === true);
  if (delay === null) return;
  armRefreshTimer(delay);
}

function scheduleRefreshRetry(): void {
  const retryDelay = Math.min(
    REFRESH_RETRY_BASE_MS * 2 ** refreshRetryAttempt,
    REFRESH_RETRY_MAX_MS
  );
  refreshRetryAttempt += 1;
  armRefreshTimer(retryDelay);
}

function runRefresh(stored: StoredDeusCloudSession): Promise<StoredDeusCloudSession | null> {
  if (!refreshInFlight) {
    const generation = sessionGeneration;
    const promise = refreshStoredSession(stored, generation).finally(() => {
      // After the write inside refreshStoredSession, which resets it to 0.
      // Only update the floor if this refresh still belongs to the active session.
      if (generation === sessionGeneration) {
        lastRefreshAt = Date.now();
      }
      if (refreshInFlight === promise) {
        refreshInFlight = null;
      }
    });
    refreshInFlight = promise;
  }
  return refreshInFlight;
}

async function runScheduledSessionRefresh(expectedSessionGeneration: number): Promise<void> {
  if (
    !refreshSchedulerActive ||
    signOutInProgress ||
    expectedSessionGeneration !== sessionGeneration
  ) {
    return;
  }
  const stored = await readSessionFile();
  if (
    !refreshSchedulerActive ||
    signOutInProgress ||
    expectedSessionGeneration !== sessionGeneration
  ) {
    return;
  }
  if (!stored || !stored.encryptedRefreshToken) return;

  const expiresAt = parseTimestamp(stored.expiresAt);
  const now = Date.now();
  const expired = !expiresAt || expiresAt <= now;
  const remaining = expiresAt ? expiresAt - now : 0;
  if (!expired && remaining > SESSION_REFRESH_WINDOW_MS) {
    scheduleRefreshForSession(stored);
    return;
  }

  try {
    const refreshed = await runRefresh(stored);
    if (expectedSessionGeneration !== sessionGeneration) return;
    if (refreshed) {
      refreshRetryAttempt = 0;
      scheduleRefreshForSession(refreshed, { justIssued: true });
    }
  } catch (error) {
    if (
      !refreshSchedulerActive ||
      signOutInProgress ||
      expectedSessionGeneration !== sessionGeneration
    ) {
      return;
    }
    logMainProcess(
      `[deus-cloud] scheduled session refresh failed: ${error instanceof Error ? error.message : String(error)}`
    );
    scheduleRefreshRetry();
  }
}

/**
 * Enable proactive background renewal for the signed-in session. Safe to call
 * when signed out: a subsequent sign-in will automatically arm the timer.
 */
export function startSessionRefreshScheduler(): Promise<void> {
  refreshSchedulerActive = true;
  refreshRetryAttempt = 0;
  const generation = sessionGeneration;
  return readSessionFile()
    .then((stored) => {
      if (!refreshSchedulerActive || signOutInProgress || generation !== sessionGeneration) return;
      scheduleRefreshForSession(stored);
    })
    .catch(() => {});
}

/** Stop background session renewal and clear any pending timer (app quit / cleanup). */
export function stopSessionRefreshScheduler(): void {
  refreshSchedulerActive = false;
  refreshRetryAttempt = 0;
  clearRefreshTimer();
}

/**
 * Set by the provisioning module at startup. A plain callback rather than an
 * import, because deus-cloud-provision already imports from here.
 */
let onSessionRefreshed: ((sessionToken: string) => void | Promise<void>) | null = null;

export function setSessionRefreshedHandler(
  handler: (sessionToken: string) => void | Promise<void>
): void {
  onSessionRefreshed = handler;
}

/**
 * Fired when a refresh is REJECTED (401 — revoked server-side, not expiry).
 * The session alone signing out while the device key stays live left "signed
 * out" in the UI with a fully authorized cloud lane underneath.
 */
let onSessionRevoked: (() => void | Promise<void>) | null = null;
let lastNotifiedRevocationKey: string | null = null;
/** Keep a reference until closed so GC never drops the click listener. */
let activeRevocationNotification: Notification | null = null;

export function setSessionRevokedHandler(handler: () => void | Promise<void>): void {
  onSessionRevoked = handler;
}

/**
 * Allowlisted short machine error codes safe to write to main.log.
 * Never log free-form server text (`message` / `error_description`) or unknown
 * values, in case an upstream response echoes an opaque token or secret.
 */
const KNOWN_REFRESH_ERROR_CODES = new Set([
  "auth_error",
  "authentication_failed",
  "expired_token",
  "invalid_client",
  "invalid_grant",
  "invalid_refresh_token",
  "invalid_request",
  "invalid_session",
  "invalid_token",
  "refresh_failed",
  "refresh_token_expired",
  "refresh_token_revoked",
  "session_expired",
  "session_revoked",
  "unauthorized",
]);

function normalizeKnownErrorCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^[A-Za-z0-9_.-]{1,40}$/u.test(trimmed)) return null;
  const canonical = trimmed.toLowerCase();
  return KNOWN_REFRESH_ERROR_CODES.has(canonical) ? canonical : null;
}

/** Extract an allowlisted machine error code from a 401 refresh JSON body. */
async function readSafeRefreshErrorCode(response: Response): Promise<string | null> {
  try {
    const body = (await response.json()) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") return null;
    const nestedError =
      body.error && typeof body.error === "object" ? (body.error as Record<string, unknown>) : null;
    return (
      normalizeKnownErrorCode(body.code) ??
      normalizeKnownErrorCode(body.error) ??
      normalizeKnownErrorCode(nestedError?.code)
    );
  } catch {
    return null;
  }
}

function notifySessionRevoked(stored: StoredDeusCloudSession): void {
  const key = `${getSessionFilePath()}::${stored.accountId}::${stored.createdAt}`;
  if (lastNotifiedRevocationKey === key) return;
  lastNotifiedRevocationKey = key;

  try {
    if (typeof Notification?.isSupported !== "function" || !Notification.isSupported()) {
      return;
    }
    const notification = new Notification({
      title: "Deus Cloud session expired",
      body: "Your Deus Cloud session expired. Sign back in to continue using Deus Cloud.",
    });
    activeRevocationNotification = notification;
    notification.on("click", () => {
      focusMainWindow();
    });
    notification.on("close", () => {
      if (activeRevocationNotification === notification) {
        activeRevocationNotification = null;
      }
    });
    notification.show();
  } catch {
    // Notifications are best-effort; never disrupt session cleanup or headless runs.
  }
}

async function handleSessionRevoked(stored: StoredDeusCloudSession): Promise<void> {
  if (explicitSignOutDepth === 0 && !signOutInProgress) {
    notifySessionRevoked(stored);
  }
  await onSessionRevoked?.();
}

/** The replacement token deus-cloud attaches when it fails after rotating. */
async function readRotatedRefreshToken(response: Response): Promise<string | null> {
  try {
    const body = (await response.json()) as { refresh_token?: unknown };
    return typeof body.refresh_token === "string" && body.refresh_token.length > 0
      ? body.refresh_token
      : null;
  } catch {
    return null;
  }
}

async function refreshStoredSession(
  stored: StoredDeusCloudSession,
  expectedSessionGeneration: number
): Promise<StoredDeusCloudSession | null> {
  if (!stored.encryptedRefreshToken) return null;
  let refreshToken: string;
  try {
    refreshToken = decryptSessionToken(stored.encryptedRefreshToken);
  } catch {
    logMainProcess("[deus-cloud] failed to decrypt stored refresh token");
    return null;
  }

  const response = await fetch(`${stored.cloudUrl}/auth/desktop/refresh`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ refresh_token: refreshToken }),
    signal: AbortSignal.timeout(15_000),
  });

  if (response.status === 401) {
    // Revoked (post-refresh, 401 is never mere expiry) — the only honest
    // outcome is a FULL local sign-out: session AND device key, or the UI
    // reads signed-out while cloud sandboxes keep working. Guard against a
    // stale 401 resolving after sign-out or a replacement sign-in.
    if (signOutInProgress || expectedSessionGeneration !== sessionGeneration) return null;
    const errorCode = await readSafeRefreshErrorCode(response);
    const cleared = await clearStoredSessionIfMatching(stored, expectedSessionGeneration);
    if (!cleared) return null;
    logMainProcess(
      `[deus-cloud] session refresh rejected (401${errorCode ? `: ${errorCode}` : ""}); signing out locally`
    );
    await handleSessionRevoked(stored);
    return null;
  }
  if (!response.ok) {
    // WorkOS rotates on every use, so a failure AFTER rotation leaves the
    // token we hold dead. deus-cloud returns the replacement on the error
    // body for exactly this case — persist it, or the next retry presents a
    // token that can never succeed and the user is forced to sign in again.
    const rotated = await readRotatedRefreshToken(response);
    if (rotated) {
      const kept = await writeStoredSessionIfMatching(
        stored,
        {
          ...stored,
          encryptedRefreshToken: encryptSessionToken(rotated),
        },
        expectedSessionGeneration
      );
      if (kept) {
        logMainProcess("[deus-cloud] refresh failed after rotation — kept the replacement token");
      }
    }
    // Server-side problem (503 CONFIG_ERROR, network): keep what we have.
    throw new Error(`session refresh failed (${response.status})`);
  }

  const body = (await response.json()) as DesktopExchangeResponse;
  if (!body.session_token || typeof body.expires_in_seconds !== "number") {
    throw new Error("Deus Cloud returned an invalid refreshed session");
  }

  // Backfill the human identity if sign-in never got it. /me is best-effort
  // AT SIGN-IN, and nothing else re-fetches it — so one transient failure
  // there used to leave the account showing as a database row forever.
  const profile =
    stored.accountName || stored.accountEmail
      ? null
      : await fetchAccountProfile(stored.cloudUrl, body.session_token);

  const next: StoredDeusCloudSession = {
    ...stored,
    ...(profile?.name ? { accountName: profile.name } : {}),
    ...(profile?.email ? { accountEmail: profile.email } : {}),
    expiresAt: new Date(Date.now() + body.expires_in_seconds * 1000).toISOString(),
    encryptedSessionToken: encryptSessionToken(body.session_token),
    ...(typeof body.refresh_token === "string" && body.refresh_token.length > 0
      ? { encryptedRefreshToken: encryptSessionToken(body.refresh_token) }
      : {}),
  };
  const persisted = await writeStoredSessionIfMatching(stored, next, expectedSessionGeneration);
  if (!persisted) {
    // Sign-out or a replacement sign-in superseded this session while the
    // refresh was in flight; writing `next` or pushing its token would
    // resurrect or overwrite the active account.
    return null;
  }
  // Establish the refresh floor immediately after the write (writeSessionFile
  // resets it to 0 for fresh sign-ins) so no concurrent read re-enters
  // refreshInFlight while the local credential push runs.
  lastRefreshAt = Date.now();
  logMainProcess("[deus-cloud] session refreshed");
  refreshRetryAttempt = 0;
  scheduleRefreshForSession(next, { justIssued: true });
  // The backend holds its OWN copy of the session token (it mints GitHub App
  // installation tokens and relay host tickets with it) and only ever receives
  // one on an explicit push. Pass the renewed token directly and await the push
  // so callers (wake recovery, 401 recovery) never re-enter readStoredSession.
  await Promise.resolve(onSessionRefreshed?.(body.session_token)).catch(() => {});
  return next;
}

/**
 * The session every caller should read. Renews silently when it is close to
 * expiry (or already past it) so a signed-in machine stays signed in — a
 * desktop app that logs you out daily is the thing this avoids.
 */
async function readStoredSession(): Promise<StoredDeusCloudSession | null> {
  const expectedSessionGeneration = sessionGeneration;
  const stored = await readSessionFile();
  if (!stored) return null;

  const expiresAt = parseTimestamp(stored.expiresAt);
  const expired = !expiresAt || expiresAt <= Date.now();
  const nearExpiry = expiresAt !== null && expiresAt - Date.now() <= SESSION_REFRESH_WINDOW_MS;

  if (!expired && !nearExpiry) return stored;

  if (!stored.encryptedRefreshToken) {
    // Pre-refresh session (or the token was never issued): expiry is
    // TERMINAL — there is nothing to renew with, so it takes the same full
    // sign-out as a revocation. Leaving the device key would keep the cloud
    // lane authorized under a UI that says signed out.
    if (expired) {
      const cleared = await clearStoredSessionIfMatching(stored, expectedSessionGeneration);
      if (cleared) {
        logMainProcess(
          "[deus-cloud] stored session expired with no refresh token; signing out locally"
        );
        await handleSessionRevoked(stored);
      }
      return null;
    }
    return stored;
  }

  // An expired token is unusable, so it always retries; a merely near-expiry
  // one waits out the floor and keeps serving in the meantime.
  if (!expired && withinRefreshFloor(Date.now())) return stored;

  try {
    const refreshed = await runRefresh(stored);
    if (refreshed) return refreshed;
    return null; // 401 path already cleared the session
  } catch (error) {
    logMainProcess(
      `[deus-cloud] session refresh failed: ${error instanceof Error ? error.message : String(error)}`
    );
    // Transient failure: a still-valid session keeps working; an expired one
    // cannot be used, but is kept on disk so the next attempt can retry.
    return expired ? null : stored;
  }
}

/**
 * Check the stored session and renew it when nearing/past expiry (or immediately
 * when `force` is set for 401 recovery, subject to the 60s refresh floor).
 * Also reschedules the proactive background timer against current wall-clock time.
 */
export async function refreshDeusCloudSession(
  options: { force?: boolean } = {}
): Promise<{ token: string | null; refreshed: boolean }> {
  const expectedSessionGeneration = sessionGeneration;
  const stored = await readSessionFile();
  if (!stored) {
    clearRefreshTimer();
    return { token: null, refreshed: false };
  }

  const expiresAt = parseTimestamp(stored.expiresAt);
  const now = Date.now();
  const expired = !expiresAt || expiresAt <= now;
  const nearExpiry = expiresAt !== null && expiresAt - now <= SESSION_REFRESH_WINDOW_MS;

  const decryptCurrent = async (session: StoredDeusCloudSession): Promise<string | null> => {
    try {
      return decryptSessionToken(session.encryptedSessionToken);
    } catch {
      logMainProcess(
        "[deus-cloud] failed to decrypt stored session token; clearing corrupt session"
      );
      await clearStoredSession();
      return null;
    }
  };

  if (!stored.encryptedRefreshToken) {
    if (expired) {
      const cleared = await clearStoredSessionIfMatching(stored, expectedSessionGeneration);
      if (cleared) {
        logMainProcess(
          "[deus-cloud] stored session expired with no refresh token; signing out locally"
        );
        await handleSessionRevoked(stored);
      }
      return { token: null, refreshed: false };
    }
    return { token: await decryptCurrent(stored), refreshed: false };
  }

  const shouldRefresh = options.force ? true : expired || nearExpiry;
  if (!shouldRefresh) {
    scheduleRefreshForSession(stored);
    return { token: await decryptCurrent(stored), refreshed: false };
  }

  if (!expired && withinRefreshFloor(now)) {
    scheduleRefreshForSession(stored);
    return { token: await decryptCurrent(stored), refreshed: false };
  }

  const generation = sessionGeneration;
  try {
    const refreshed = await runRefresh(stored);
    if (!refreshed) return { token: null, refreshed: false };
    return { token: await decryptCurrent(refreshed), refreshed: true };
  } catch (error) {
    logMainProcess(
      `[deus-cloud] session refresh failed: ${error instanceof Error ? error.message : String(error)}`
    );
    if (refreshSchedulerActive && !signOutInProgress && generation === sessionGeneration) {
      scheduleRefreshRetry();
    }
    return {
      token: expired ? null : await decryptCurrent(stored),
      refreshed: false,
    };
  }
}

let sessionFileOp: Promise<void> = Promise.resolve();

function runSessionFileOp<T>(op: () => Promise<T>): Promise<T> {
  const next = sessionFileOp.then(op, op);
  sessionFileOp = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

async function writeSessionFile(session: StoredDeusCloudSession): Promise<void> {
  // Live for the SIGN-IN caller only: a fresh sign-in must be free to renew
  // immediately even if a refresh ran seconds before sign-out. For the
  // refresh caller this is a no-op — its .finally overwrites the floor.
  lastRefreshAt = 0;
  lastNotifiedRevocationKey = null;
  await writeJsonFile(getSessionFilePath(), session);
}

function isSameStoredSession(
  a: Partial<StoredDeusCloudSession> | null,
  b: StoredDeusCloudSession
): boolean {
  return (
    a !== null &&
    a.version === SESSION_FILE_VERSION &&
    a.accountId === b.accountId &&
    a.createdAt === b.createdAt &&
    a.encryptedSessionToken === b.encryptedSessionToken &&
    a.encryptedRefreshToken === b.encryptedRefreshToken
  );
}

async function writeStoredSessionIfMatching(
  expected: StoredDeusCloudSession,
  next: StoredDeusCloudSession,
  expectedSessionGeneration: number
): Promise<boolean> {
  return runSessionFileOp(async () => {
    if (signOutInProgress || expectedSessionGeneration !== sessionGeneration) return false;
    const current = await readJsonFile<Partial<StoredDeusCloudSession>>(getSessionFilePath());
    if (!isSameStoredSession(current, expected)) return false;
    await writeSessionFile(next);
    return true;
  });
}

/** Whether a session file exists at all — plain file read, NO keyring contact. */
export async function hasStoredSessionFile(): Promise<boolean> {
  return (await readJsonFile<{ version?: number }>(getSessionFilePath())) !== null;
}

async function removeSessionFile(): Promise<void> {
  sessionGeneration += 1;
  lastRefreshAt = 0;
  refreshRetryAttempt = 0;
  clearRefreshTimer();
  await removeFile(getSessionFilePath());
}

async function clearStoredSession(): Promise<void> {
  await runSessionFileOp(() => removeSessionFile());
}

async function clearStoredSessionIfMatching(
  expected: StoredDeusCloudSession,
  expectedSessionGeneration: number
): Promise<boolean> {
  return runSessionFileOp(async () => {
    if (signOutInProgress || expectedSessionGeneration !== sessionGeneration) return false;
    const current = await readJsonFile<Partial<StoredDeusCloudSession>>(getSessionFilePath());
    if (!isSameStoredSession(current, expected)) return false;
    await removeSessionFile();
    return true;
  });
}

async function commitStoredSession(
  stored: StoredDeusCloudSession,
  isCurrent: () => boolean,
  onCommitted: () => void
): Promise<boolean> {
  return runSessionFileOp(async () => {
    if (!isCurrent()) return false;
    const previous = await readJsonFile<StoredDeusCloudSession>(getSessionFilePath());
    if (!isCurrent()) return false;
    await writeSessionFile(stored);
    if (!isCurrent()) {
      if (previous !== null) {
        await writeSessionFile(previous);
      } else {
        await removeSessionFile();
      }
      return false;
    }
    sessionGeneration += 1;
    refreshInFlight = null;
    onCommitted();
    refreshRetryAttempt = 0;
    scheduleRefreshForSession(stored, { justIssued: true });
    return true;
  });
}

const encryptSessionToken = encryptSecret;
const decryptSessionToken = decryptSecret;

function parseDesktopAuthConfig(body: DesktopAuthConfigResponse | null): DesktopAuthConfig {
  if (
    !body ||
    typeof body.authorization_endpoint !== "string" ||
    typeof body.client_id !== "string" ||
    body.provider !== "authkit" ||
    typeof body.redirect_uri !== "string"
  ) {
    throw new Error("Deus Cloud returned invalid desktop login configuration");
  }

  const endpoint = new URL(body.authorization_endpoint);
  if (endpoint.protocol !== "https:" && endpoint.protocol !== "http:") {
    throw new Error("Deus Cloud returned invalid WorkOS authorization endpoint");
  }

  if (body.client_id.length === 0) {
    throw new Error("Deus Cloud returned an empty WorkOS client ID");
  }
  resolveDesktopRedirectUri(body.redirect_uri, 1);

  return {
    authorizationEndpoint: endpoint.toString(),
    clientId: body.client_id,
    provider: "authkit",
    redirectUri: body.redirect_uri,
  };
}

async function fetchDesktopAuthConfig(cloudUrl: string): Promise<DesktopAuthConfig> {
  const response = await fetch(cloudEndpointUrl(cloudUrl, "/auth/desktop/config"));
  const body = (await response.json().catch(() => null)) as DesktopAuthConfigResponse | null;

  if (!response.ok) {
    throw new Error("Deus Cloud desktop login is not configured");
  }

  return parseDesktopAuthConfig(body);
}

async function exchangeDesktopCode(input: {
  cloudUrl: string;
  code: string;
  verifier: string;
}): Promise<StoredDeusCloudSession> {
  const response = await fetch(cloudEndpointUrl(input.cloudUrl, "/auth/desktop/exchange"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      code: input.code,
      code_verifier: input.verifier,
    }),
  });

  const body = (await response.json().catch(() => null)) as DesktopExchangeResponse | null;
  if (!response.ok) {
    throw new Error("Deus Cloud rejected the desktop login");
  }

  if (
    !body ||
    typeof body.session_token !== "string" ||
    body.session_token.length === 0 ||
    body.token_type !== "Bearer" ||
    typeof body.account_id !== "string" ||
    body.account_id.length === 0 ||
    typeof body.expires_in_seconds !== "number" ||
    !Number.isFinite(body.expires_in_seconds) ||
    body.expires_in_seconds <= 0
  ) {
    throw new Error("Deus Cloud returned an invalid desktop session");
  }

  const profile = await fetchAccountProfile(input.cloudUrl, body.session_token);

  return {
    version: SESSION_FILE_VERSION,
    accountId: body.account_id,
    ...(profile.name ? { accountName: profile.name } : {}),
    ...(profile.email ? { accountEmail: profile.email } : {}),
    ...(typeof body.refresh_token === "string" && body.refresh_token.length > 0
      ? { encryptedRefreshToken: encryptSessionToken(body.refresh_token) }
      : {}),
    tokenType: "Bearer",
    expiresAt: new Date(Date.now() + body.expires_in_seconds * 1000).toISOString(),
    encryptedSessionToken: encryptSessionToken(body.session_token),
    cloudUrl: input.cloudUrl,
    createdAt: new Date().toISOString(),
  };
}

/**
 * Human identity for the signed-in account. Best-effort by design: the
 * session is already valid at this point, so a /me failure degrades the
 * Account card to the raw id rather than failing the sign-in.
 */
async function fetchAccountProfile(
  cloudUrl: string,
  sessionToken: string
): Promise<{ name?: string; email?: string }> {
  try {
    const response = await fetch(`${cloudUrl}/me`, {
      headers: { authorization: `Bearer ${sessionToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return {};
    const body = (await response.json()) as { account?: { name?: unknown; email?: unknown } };
    return {
      ...(typeof body.account?.name === "string" ? { name: body.account.name } : {}),
      ...(typeof body.account?.email === "string" ? { email: body.account.email } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * Recompute and broadcast the session status. For callers OUTSIDE this
 * module — startup provisioning mints in the background and must announce
 * completion, or renderer caches keep "no platform key" until a remount.
 */
export async function announceDeusCloudAuthChanged(): Promise<void> {
  broadcastAuthChanged(await getDeusCloudSessionStatus());
}

function broadcastAuthChanged(status: DeusCloudSessionStatus): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send("deus_cloud:changed", status);
    }
  }
}

function broadcastLoginUrl(loginUrl: string | null): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send("deus_cloud:login_url", loginUrl);
    }
  }
}

function finishPendingLogin(
  error: Error | null,
  status?: DeusCloudSessionStatus,
  expectedPending?: PendingLogin,
  options?: { cancelled?: boolean }
): void {
  const pending = pendingLogin;
  if (!pending) return;
  if (expectedPending && pending !== expectedPending) return;
  clearTimeout(pending.timeout);
  pendingLogin = null;
  broadcastLoginUrl(null);
  void pending.closeCallbackServer();

  if (error) {
    pending.reject(error);
    return;
  }

  if (options?.cancelled) {
    pending.resolve({
      success: false,
      cancelled: true,
      session: status ?? toPublicStatus(null, pending.cloudUrl),
    });
    return;
  }

  pending.resolve({
    success: true,
    session: status ?? toPublicStatus(null, pending.cloudUrl),
  });
}

export async function getDeusCloudSessionStatus(): Promise<DeusCloudSessionStatus> {
  return enrichWithCredentialStatus(toPublicStatus(await readStoredSession()));
}

export async function getStoredDeusCloudSessionToken(): Promise<string | null> {
  const session = await readStoredSession();
  if (!session) return null;
  try {
    return decryptSessionToken(session.encryptedSessionToken);
  } catch {
    logMainProcess("[deus-cloud] failed to decrypt stored session token; clearing corrupt session");
    await clearStoredSession();
    return null;
  }
}

export async function signOutDeusCloud(): Promise<DeusCloudAuthResult> {
  explicitSignOutDepth += 1;
  try {
    // Read the token BEFORE the flag goes up: refreshStoredSession's guard
    // returns null while it is set, and an EXPIRED session (the common
    // opened-after-a-day case) must refresh to yield a token at all — so
    // reading inside would hand the revoke below nothing, deleting the key
    // locally while leaving it alive on the platform forever.
    const sessionToken = await getStoredDeusCloudSessionToken().catch(() => null);
    signOutInProgress = true;
    try {
      return await performSignOut(sessionToken);
    } finally {
      signOutInProgress = false;
    }
  } finally {
    explicitSignOutDepth -= 1;
  }
}

async function performSignOut(sessionToken: string | null): Promise<DeusCloudAuthResult> {
  loginGeneration += 1;
  sessionGeneration += 1;
  refreshInFlight = null;
  lastNotifiedRevocationKey = null;
  const pending = pendingLogin;
  if (pending) {
    finishPendingLogin(new Error("Deus Cloud sign-in was cancelled"), undefined, pending);
  }

  // Session file first: revokeDeviceKeys ends with a credentials push to the
  // backend, and that push must read an EMPTY session — not hand the backend
  // a live token for the account the user just left.
  await clearStoredSession();
  // Revoke THIS device's platform keys with the token captured above; local
  // deletion inside also locks the device out even when offline.
  await revokeDeviceKeys(sessionToken).catch(() => {});

  const session = await getDeusCloudSessionStatus();
  broadcastAuthChanged(session);
  return { success: true, session };
}

export async function cancelDeusCloudLogin(): Promise<void> {
  if (!loginStartInProgress && !pendingLogin) return;
  loginGeneration += 1;
  const pending = pendingLogin;
  if (!pending) return;
  finishPendingLogin(null, undefined, pending, { cancelled: true });
}

export async function startDeusCloudLogin(): Promise<DeusCloudAuthResult> {
  if (loginStartInProgress || pendingLogin) {
    throw new Error("Deus Cloud sign-in is already in progress");
  }

  loginStartInProgress = true;
  const cloudUrl = resolveDeusCloudUrl();
  const state = createDesktopState();
  const pkce = createDesktopPkcePair();
  const generation = loginGeneration;
  let callbackServer: DesktopCallbackServer;
  try {
    callbackServer = await createDesktopCallbackServer(state);
    if (generation !== loginGeneration) {
      callbackServer.waitForCallback.catch(() => {});
      await callbackServer.close();
      loginStartInProgress = false;
      return {
        success: false,
        cancelled: true,
        session: toPublicStatus(null, cloudUrl),
      };
    }
  } catch (error) {
    loginStartInProgress = false;
    throw error;
  }

  let resolveLogin!: (value: DeusCloudAuthResult) => void;
  let rejectLogin!: (error: Error) => void;
  const resultPromise = new Promise<DeusCloudAuthResult>((resolve, reject) => {
    resolveLogin = resolve;
    rejectLogin = reject;
  });

  const pending: PendingLogin = {
    generation,
    state,
    verifier: pkce.verifier,
    cloudUrl,
    loginUrl: null,
    closeCallbackServer: callbackServer.close,
    timeout: setTimeout(() => {
      finishPendingLogin(new Error("Deus Cloud sign-in timed out"), undefined, pending);
    }, LOGIN_TIMEOUT_MS),
    resolve: resolveLogin,
    reject: rejectLogin,
  };
  pendingLogin = pending;
  loginStartInProgress = false;

  void (async () => {
    try {
      const config = await fetchDesktopAuthConfig(cloudUrl);
      if (pendingLogin !== pending) return;

      const loginUrl = buildDesktopLoginUrl({
        config,
        callbackPort: Number(new URL(callbackServer.redirectUri).port),
        state,
        codeChallenge: pkce.challenge,
      });
      if (pendingLogin !== pending) return;

      pending.loginUrl = loginUrl;
      broadcastLoginUrl(loginUrl);
      await shell.openExternal(loginUrl);
    } catch (error) {
      finishPendingLogin(
        error instanceof Error ? error : new Error("Could not open Deus Cloud"),
        undefined,
        pending
      );
    }
  })();

  void (async () => {
    try {
      const callback = await callbackServer.waitForCallback;
      await completeDesktopLogin(callback);
    } catch (error) {
      finishPendingLogin(
        error instanceof Error ? error : new Error("Deus Cloud sign-in failed"),
        undefined,
        pending
      );
    }
  })();

  return resultPromise;
}

async function completeDesktopLogin(callback: DesktopAuthCallback): Promise<void> {
  let activePending: PendingLogin | null = null;
  try {
    const pending = pendingLogin;
    if (!pending) {
      return;
    }
    activePending = pending;
    const generation = pending.generation;
    if (callback.state !== pending.state) {
      throw new Error("Deus Cloud sign-in state did not match");
    }

    const stored = await exchangeDesktopCode({
      cloudUrl: pending.cloudUrl,
      code: callback.code,
      verifier: pending.verifier,
    });
    if (pendingLogin !== pending || generation !== loginGeneration) return;

    const session = await enrichWithCredentialStatus(toPublicStatus(stored));
    if (pendingLogin !== pending || generation !== loginGeneration) return;

    const committed = await commitStoredSession(
      stored,
      () => pendingLogin === pending && generation === loginGeneration,
      () => {
        broadcastAuthChanged(session);
        finishPendingLogin(null, session, pending);
      }
    );
    if (!committed) return;

    // The D1 handshake: mint this device's platform key and hand credentials
    // to the backend, then re-broadcast so Settings flips to "key active".
    // Captured before the token read: a sign-out during that read ends this run,
    // even when the read still returns this session's token.
    const provisionGeneration = generation;
    void (async () => {
      const token = await getStoredDeusCloudSessionToken();
      if (!token || provisionGeneration !== loginGeneration) return;
      // A session that ended meanwhile is handled inside: its minted key is
      // revoked, never stored or pushed. Revoking here as well would delete the
      // keys of a sign-in that came after it.
      await provisionAfterLogin(token, stored.cloudUrl, provisionGeneration);
      if (provisionGeneration !== loginGeneration) return;
      broadcastAuthChanged(await getDeusCloudSessionStatus());
    })();
  } catch (error) {
    const normalized = error instanceof Error ? error : new Error("Deus Cloud sign-in failed");
    finishPendingLogin(normalized, undefined, activePending ?? undefined);
    if (activePending && activePending.generation === loginGeneration) {
      broadcastAuthChanged(await getDeusCloudSessionStatus());
    }
  }
}

export function registerDeusCloudAuthHandlers(): void {
  ipcMain.handle("deus_cloud:get_session", () => getDeusCloudSessionStatus());
  ipcMain.handle("deus_cloud:start_login", () => startDeusCloudLogin());
  ipcMain.handle("deus_cloud:cancel_login", () => cancelDeusCloudLogin());
  ipcMain.handle("deus_cloud:sign_out", () => signOutDeusCloud());
  ipcMain.handle("deus_cloud:retry_provision", async () => {
    const result = await retryDeviceKeyProvisioning();
    broadcastAuthChanged(await getDeusCloudSessionStatus());
    return result;
  });
}
