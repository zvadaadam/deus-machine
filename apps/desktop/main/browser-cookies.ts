/**
 * Main-process cookie injection for the in-app browser.
 *
 * The backend reads + decrypts cookies from the user's real Chromium profiles
 * (see browser-import.service.ts) and forwards them here. We write them into
 * the `persist:browser` session — the partition the in-app Browser tab
 * `<webview>` uses (see apps/web/.../webview-manager.ts) — so pages opened in
 * Deus's Browser stay signed in. Local chats browse with those sign-ins too.
 *
 * This is the one step that needs a native Electron API (`session.cookies`),
 * so it lives in main rather than the backend.
 */

import { ipcMain, session, webContents } from "electron";
import { WEBVIEW_PARTITION } from "../../../shared/browser";
import type { ImportCookie, ImportCookiesResult } from "../../../shared/types/browser-import";

interface ClearOriginDataResult {
  success: boolean;
  clearedCookies?: number;
  error?: string;
}

function parseHttpOrigin(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function cookieMatchesHost(cookie: { domain?: string }, targetHostname: string): boolean {
  if (!cookie.domain) return false;
  const host = targetHostname.toLowerCase();
  const domain = cookie.domain.toLowerCase();
  if (domain.startsWith(".")) {
    const bare = domain.slice(1);
    return host === bare || host.endsWith(domain);
  }
  return host === domain;
}

function cookieRemovalUrl(
  origin: string,
  cookie: { domain?: string; path?: string; secure?: boolean }
): string {
  const parsed = new URL(origin);
  const protocol = cookie.secure ? "https:" : parsed.protocol;
  const host = cookie.domain ? cookie.domain.replace(/^\./, "") : parsed.hostname;
  const path = cookie.path && cookie.path.startsWith("/") ? cookie.path : "/";
  return `${protocol}//${host}${path}`;
}

export function registerBrowserCookieHandlers(): void {
  ipcMain.handle(
    "browser_import_cookies",
    async (_e, { cookies }: { cookies: ImportCookie[] }): Promise<ImportCookiesResult> => {
      if (!Array.isArray(cookies)) {
        return {
          success: false,
          imported: 0,
          failed: 0,
          error: "Deus couldn't read the cookies. Try importing them again.",
        };
      }

      const ses = session.fromPartition(WEBVIEW_PARTITION);
      let imported = 0;
      let failed = 0;

      for (const c of cookies) {
        try {
          await ses.cookies.set({
            url: c.url,
            name: c.name,
            value: c.value,
            // Host-only cookies (incl. __Host-) require `domain` absent, or
            // Electron widens their scope / rejects them outright.
            ...(c.hostOnly ? {} : { domain: c.domain }),
            path: c.path,
            secure: c.secure,
            httpOnly: c.httpOnly,
            expirationDate: c.expirationDate,
            sameSite: c.sameSite,
          });
          imported += 1;
        } catch {
          // A single malformed cookie shouldn't abort the whole import — Chrome
          // stores edge cases Electron rejects. Skip and keep going.
          failed += 1;
        }
      }

      // set() buffers writes; flush so imported cookies survive an immediate quit.
      await ses.cookies.flushStore();

      return { success: true, imported, failed };
    }
  );

  // Wipe the in-app browser session — the honest "disconnect", since imported
  // cookies commingle in one partition and can't be attributed back to a
  // source profile. Clears cookies + storage + HTTP cache.
  ipcMain.handle("browser_clear_session", async (): Promise<{ success: boolean }> => {
    const ses = session.fromPartition(WEBVIEW_PARTITION);
    await ses.clearStorageData(); // cookies + local/session/IndexedDB storage
    await ses.clearCache();
    // Clearing storage/cache doesn't reset a live page's in-memory state — an
    // SPA holding a token in memory would stay authenticated until reloaded.
    // Reload the open guests in this partition so the clear actually takes hold.
    for (const wc of webContents.getAllWebContents()) {
      if (!wc.isDestroyed() && wc.session === ses) wc.reload();
    }
    return { success: true };
  });

  // Clear site storage and cookies scoped to a single HTTP(S) origin in the
  // persist:browser partition, leaving other origins intact.
  ipcMain.handle(
    "browser_clear_origin_data",
    async (_e, args: { origin?: unknown } | undefined): Promise<ClearOriginDataResult> => {
      const origin = parseHttpOrigin(args?.origin);
      if (!origin) {
        return {
          success: false,
          error: "Open an HTTP or HTTPS page before clearing its site data.",
        };
      }

      try {
        const ses = session.fromPartition(WEBVIEW_PARTITION);
        const targetHost = new URL(origin).hostname;
        // Enumerate cookies before clearStorageData without a request-path filter
        // so path-scoped domain cookies (e.g. Domain=.example.com; Path=/api) and
        // host-only cookies cleared by clearStorageData are both accounted for.
        const allCookies = await ses.cookies.get({});
        const matchingCookies = allCookies.filter((cookie) =>
          cookieMatchesHost(cookie, targetHost)
        );

        await ses.clearStorageData({ origin });

        for (const cookie of matchingCookies) {
          await ses.cookies.remove(cookieRemovalUrl(origin, cookie), cookie.name);
        }
        await ses.cookies.flushStore();

        return { success: true, clearedCookies: matchingCookies.length };
      } catch (err) {
        return {
          success: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  );
}
