import { capabilities } from "../capabilities";
import { api } from "@shared/api";
import { getErrorMessage } from "@shared/lib/errors";
import type { DeusCloudAuthResult, DeusCloudSessionStatus } from "@shared/types";
import type { GithubAppState } from "@shared/types/github";
import { call } from "@/platform/ws";
import { cloudSessionClaims, readCloudSessionBearer } from "@/platform/ws/cloud-session";
import { openExternalPending } from "./window";
import { isCloudDirectWebMode } from "@/shared/config/webDirectMode";
import { isRelayMode } from "@/shared/config/backend.config";
import { queryClient } from "@/shared/api/queryClient";
import { applyDeusCloudAuthChange } from "@/shared/api/cloudAuthCache";
import {
  clearWebCloudSession,
  beginWebCloudLogin,
  markWebCloudSignOut,
  resolveDeusCloudUrl,
} from "@/features/session/cloud/webCloudDirectConfig";

const WEB_SESSION: DeusCloudSessionStatus = {
  signedIn: false,
  accountId: null,
  expiresAt: null,
  tokenType: null,
  cloudUrl: "https://cloud.deusmachine.ai",
  hasPlatformKey: false,
};

/**
 * A browser holds its own Deus Cloud session in web-direct mode and to reach a
 * computer through the relay; only the desktop app signs in through its main process.
 */
const browserSession = (): boolean =>
  isCloudDirectWebMode() ||
  isRelayMode() ||
  (typeof window !== "undefined" &&
    (window.location.pathname === "/connect" || window.location.pathname.startsWith("/connect/")));

interface WebAccountProfile {
  accountName: string | null;
  accountEmail: string | null;
}

const profileCache = new Map<string, Promise<WebAccountProfile>>();

async function fetchWebAccountProfile(
  cloudUrl: string,
  bearer: string
): Promise<WebAccountProfile> {
  const existing = profileCache.get(bearer);
  if (existing) return existing;
  const pending = (async (): Promise<WebAccountProfile> => {
    if (typeof fetch !== "function") return { accountName: null, accountEmail: null };
    try {
      const response = await fetch(`${cloudUrl}/me`, {
        headers: { authorization: `Bearer ${bearer}` },
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) return { accountName: null, accountEmail: null };
      const body = (await response.json()) as {
        account?: { name?: unknown; email?: unknown };
        name?: unknown;
        email?: unknown;
      };
      const rawName = body.account?.name ?? body.name;
      const rawEmail = body.account?.email ?? body.email;
      return {
        accountName: typeof rawName === "string" && rawName.trim() ? rawName.trim() : null,
        accountEmail: typeof rawEmail === "string" && rawEmail.trim() ? rawEmail.trim() : null,
      };
    } catch {
      return { accountName: null, accountEmail: null };
    }
  })();
  // Keep only the active bearer cached; clear failed/empty lookups after a minute so recovery works.
  profileCache.clear();
  profileCache.set(bearer, pending);
  void pending.then((result) => {
    if (!result.accountName && !result.accountEmail && profileCache.get(bearer) === pending) {
      profileCache.delete(bearer);
    }
  });
  return pending;
}

/**
 * In web-direct or relay mode the browser's own bearer IS the Deus Cloud session — the
 * canonical session query must reflect it, or Settings tells a signed-in web
 * user they're signed out and offers desktop-only buttons. Claims are read from
 * the JWT payload (display only; agnt verifies the signature on every request).
 */
function webDirectSession(): { status: DeusCloudSessionStatus; bearer: string } | null {
  try {
    const bearer = readCloudSessionBearer();
    if (bearer === null) return null;
    const payload = cloudSessionClaims(bearer);
    // Retire the account's cache and direct socket on this passive check. A 401 handles re-auth.
    if (!payload || (typeof payload.exp === "number" && payload.exp * 1000 <= Date.now())) {
      profileCache.clear();
      clearWebCloudSession();
      applyDeusCloudAuthChange(queryClient, { ...WEB_SESSION, cloudUrl: resolveDeusCloudUrl() });
      return null;
    }
    return {
      bearer,
      status: {
        signedIn: true,
        accountId: payload.sub,
        expiresAt:
          typeof payload.exp === "number" ? new Date(payload.exp * 1000).toISOString() : null,
        tokenType: "Bearer",
        cloudUrl: resolveDeusCloudUrl(),
        hasPlatformKey: false,
      },
    };
  } catch {
    return null;
  }
}

export async function getSession(): Promise<DeusCloudSessionStatus> {
  if (!capabilities.ipcInvoke || !window.electronAPI?.getDeusCloudSession) {
    if (browserSession()) {
      const current = webDirectSession();
      if (!current) return { ...WEB_SESSION, cloudUrl: resolveDeusCloudUrl() };
      const profile = await fetchWebAccountProfile(current.status.cloudUrl, current.bearer);
      return { ...current.status, ...profile };
    }
    return WEB_SESSION;
  }

  return window.electronAPI.getDeusCloudSession();
}

export async function startLogin(): Promise<DeusCloudAuthResult> {
  if (!capabilities.ipcInvoke || !window.electronAPI?.startDeusCloudLogin) {
    if (browserSession()) {
      // Full-page redirect through the deus-web WorkOS flow; the promise result
      // is moot once navigation starts.
      beginWebCloudLogin(`${window.location.pathname}${window.location.search}`);
      return { success: true, session: webDirectSession()?.status ?? WEB_SESSION };
    }
    return {
      success: false,
      session: WEB_SESSION,
      error: "Deus Cloud sign-in requires the desktop app",
    };
  }

  return window.electronAPI.startDeusCloudLogin();
}

export async function cancelLogin(): Promise<void> {
  if (!capabilities.ipcInvoke || !window.electronAPI?.cancelDeusCloudLogin) return;
  await window.electronAPI.cancelDeusCloudLogin();
}

export async function signOut(): Promise<DeusCloudAuthResult> {
  if (!capabilities.ipcInvoke || !window.electronAPI?.signOutDeusCloud) {
    if (browserSession()) {
      markWebCloudSignOut();
      profileCache.clear();
      clearWebCloudSession();
      // The account boundary is NOW, not when the remote call settles: drop
      // every account-scoped cache and the direct token (which tears its
      // socket down) before the bounded logout — the caller's own teardown on
      // resolve is idempotent.
      const signedOut = { ...WEB_SESSION, cloudUrl: resolveDeusCloudUrl() };
      applyDeusCloudAuthChange(queryClient, signedOut);
      await fetch(`${resolveDeusCloudUrl()}/auth/logout`, {
        method: "POST",
        credentials: "include",
        signal: AbortSignal.timeout(3000),
      }).catch(() => {});
      return { success: true, session: signedOut };
    }
    return {
      success: false,
      session: WEB_SESSION,
      error: "Deus Cloud sign-out requires the desktop app",
    };
  }

  return window.electronAPI.signOutDeusCloud();
}

/** Re-run device-key provisioning after a failed post-login mint. */
export async function retryProvision(): Promise<{ ok: boolean; error?: string }> {
  if (!capabilities.ipcInvoke || !window.electronAPI?.retryDeusCloudProvision) {
    return { ok: false, error: "Cloud setup requires the desktop app" };
  }
  return (await window.electronAPI.retryDeusCloudProvision()) as { ok: boolean; error?: string };
}

export function onAuthChanged(callback: (session: DeusCloudSessionStatus) => void): () => void {
  if (!capabilities.ipcEventListeners || !window.electronAPI?.onDeusCloudAuthChanged) {
    return () => {};
  }

  return window.electronAPI.onDeusCloudAuthChanged(callback);
}

export function onLoginUrlChanged(callback: (url: string | null) => void): () => void {
  if (!capabilities.ipcEventListeners || !window.electronAPI?.onDeusCloudLoginUrl) {
    return () => {};
  }

  return window.electronAPI.onDeusCloudLoginUrl(callback);
}

/** The Deus GitHub App for an organization (the default one when none is named). */
export const getGithubAppStatus = (organizationId?: string | null): Promise<GithubAppState> =>
  call(api.githubApp, { organizationId });

/** Whether this client can install the GitHub App: any client with a computer behind it. */
export const canInstallGithubApp = (): boolean => !isCloudDirectWebMode();

/** Open GitHub's page to install the Deus GitHub App for an organization (the default one when none is named). */
export async function installGithubApp(
  organizationId?: string | null
): Promise<{ ok: boolean; error?: string }> {
  const tab = openExternalPending();
  try {
    await tab.open((await call(api.githubAppInstallUrl, { organizationId })).url);
    return { ok: true };
  } catch (error) {
    tab.cancel();
    return { ok: false, error: getErrorMessage(error) };
  }
}
