import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const electronMocks = vi.hoisted(() => ({
  openExternal: vi.fn(),
  appFocus: vi.fn(),
  windowMinimized: false,
  windowRestore: vi.fn(),
  windowShow: vi.fn(),
  windowFocus: vi.fn(),
  notificationsSupported: true,
  failDecrypt: false,
  notifications: [] as Array<{
    title: string;
    body: string;
    show: ReturnType<typeof vi.fn>;
    handlers: Map<string, () => void>;
  }>,
  userDataDir: "",
  sentEvents: [] as Array<{ channel: string; payload: unknown }>,
}));

/**
 * Seams on file reads/writes: allow tests to pause specific session or credential
 * file I/O mid-flight to verify cancellation and sign-out races deterministically.
 */
const fileReads = vi.hoisted(() => ({
  holdNextSessionRead: false,
  held: null as null | (() => void),
  holdNextCredentialsRead: false,
  heldCredentialsRead: null as null | (() => void),
  holdNextSessionWrite: false,
  heldSessionWrite: null as null | (() => void),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const readFile = (async (...args: Parameters<typeof actual.readFile>) => {
    const filePath = String(args[0]);
    if (fileReads.holdNextCredentialsRead && filePath.endsWith("deus-cloud-credentials.json")) {
      fileReads.holdNextCredentialsRead = false;
      await new Promise<void>((resolve) => (fileReads.heldCredentialsRead = resolve));
    }
    const content = await actual.readFile(...args);
    if (fileReads.holdNextSessionRead && filePath.endsWith("deus-cloud-session.json")) {
      fileReads.holdNextSessionRead = false;
      await new Promise<void>((resolve) => (fileReads.held = resolve));
    }
    return content;
  }) as typeof actual.readFile;
  const rename = (async (...args: Parameters<typeof actual.rename>) => {
    const destPath = String(args[1]);
    if (fileReads.holdNextSessionWrite && destPath.endsWith("deus-cloud-session.json")) {
      fileReads.holdNextSessionWrite = false;
      await new Promise<void>((resolve) => (fileReads.heldSessionWrite = resolve));
    }
    return actual.rename(...args);
  }) as typeof actual.rename;
  return { ...actual, default: { ...actual, readFile, rename }, readFile, rename };
});

vi.mock("electron", () => ({
  app: {
    getPath: (name: string) => {
      if (name !== "userData") throw new Error(`unexpected app path: ${name}`);
      return electronMocks.userDataDir;
    },
    focus: electronMocks.appFocus,
    setAsDefaultProtocolClient: vi.fn(),
  },
  BrowserWindow: {
    getAllWindows: () => [
      {
        isDestroyed: () => false,
        isMinimized: () => electronMocks.windowMinimized,
        restore: electronMocks.windowRestore,
        show: electronMocks.windowShow,
        focus: electronMocks.windowFocus,
        webContents: {
          send: (channel: string, payload: unknown) => {
            electronMocks.sentEvents.push({ channel, payload });
          },
        },
      },
    ],
  },
  ipcMain: {
    handle: vi.fn(),
  },
  Notification: class MockNotification {
    static isSupported = () => electronMocks.notificationsSupported;
    readonly title: string;
    readonly body: string;
    readonly show = vi.fn();
    readonly handlers = new Map<string, () => void>();
    constructor(opts: { title: string; body: string }) {
      this.title = opts.title;
      this.body = opts.body;
      electronMocks.notifications.push(this);
    }
    on(event: string, listener: () => void) {
      this.handlers.set(event, listener);
      return this;
    }
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value, "utf8"),
    decryptString: (value: Buffer) => {
      if (electronMocks.failDecrypt) throw new Error("corrupt ciphertext");
      return value.toString("utf8");
    },
  },
  shell: {
    openExternal: electronMocks.openExternal,
  },
}));

import {
  cancelDeusCloudLogin,
  getDeusCloudSessionStatus,
  getStoredDeusCloudSessionToken,
  refreshDeusCloudSession,
  setSessionRefreshedHandler,
  setSessionRevokedHandler,
  signOutDeusCloud,
  startDeusCloudLogin,
  startSessionRefreshScheduler,
  stopSessionRefreshScheduler,
} from "../../../apps/desktop/main/deus-cloud-auth";
import { listOrgKeys } from "../../../apps/desktop/main/cloud-credentials";
import {
  provisionAtStartup,
  pushCloudCredentialsToBackend,
  setBackendAuthToken,
} from "../../../apps/desktop/main/deus-cloud-provision";
import { getRecentMainProcessLines } from "../../../apps/desktop/main/startup-diagnostics";

const originalFetch = global.fetch;
const originalEnv = { ...process.env };

beforeEach(async () => {
  vi.clearAllMocks();
  electronMocks.sentEvents = [];
  electronMocks.notifications = [];
  electronMocks.notificationsSupported = true;
  electronMocks.windowMinimized = false;
  electronMocks.failDecrypt = false;
  setSessionRevokedHandler(() => {});
  fileReads.holdNextSessionRead = false;
  fileReads.held = null;
  fileReads.holdNextCredentialsRead = false;
  fileReads.heldCredentialsRead = null;
  fileReads.holdNextSessionWrite = false;
  fileReads.heldSessionWrite = null;
  electronMocks.userDataDir = await mkdtemp(join(tmpdir(), "deus-cloud-auth-"));
  process.env.DEUS_MACHINE_CLOUD_URL = "https://cloud.test";
});

afterEach(async () => {
  stopSessionRefreshScheduler();
  global.fetch = originalFetch;
  process.env = { ...originalEnv };
  await rm(electronMocks.userDataDir, { recursive: true, force: true });
});

describe("desktop session refresh", () => {
  /** Sign in once so a real session file (with a refresh token) exists. */
  async function signIn(expiresInSeconds: number): Promise<void> {
    global.fetch = vi.fn(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/auth/desktop/config") {
        return Response.json({
          authorization_endpoint: "https://api.workos.test/user_management/authorize",
          client_id: "client_test",
          provider: "authkit",
          redirect_uri: "http://127.0.0.1:*/auth/callback",
        });
      }
      if (url.hostname === "127.0.0.1") return originalFetch(input, init);
      if (url.pathname === "/auth/desktop/exchange") {
        return Response.json({
          session_token: "session-v1",
          token_type: "Bearer",
          expires_in_seconds: expiresInSeconds,
          account_id: "user_test",
          refresh_token: "refresh-v1",
        });
      }
      if (url.pathname === "/me")
        return Response.json({ account: { name: "Ada", email: "a@b.c" } });
      throw new Error(`unexpected fetch: ${url.toString()}`);
    }) as typeof fetch;

    const login = startDeusCloudLogin();
    await vi.waitFor(() => expect(electronMocks.openExternal).toHaveBeenCalledTimes(1));
    const loginUrl = new URL(electronMocks.openExternal.mock.calls[0]?.[0] as string);
    const callbackUrl = new URL(loginUrl.searchParams.get("redirect_uri") ?? "");
    callbackUrl.searchParams.set("code", "workos-code");
    callbackUrl.searchParams.set("state", loginUrl.searchParams.get("state") ?? "");
    await originalFetch(callbackUrl);
    await expect(login).resolves.toMatchObject({ success: true });
  }

  it("renews silently when the session is near expiry, keeping the user signed in", async () => {
    await signIn(60); // inside the 6h refresh window

    let refreshBody: Record<string, unknown> | null = null;
    global.fetch = vi.fn(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/auth/desktop/refresh") {
        refreshBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({
          session_token: "session-v2",
          token_type: "Bearer",
          expires_in_seconds: 24 * 60 * 60,
          account_id: "user_test",
          refresh_token: "refresh-v2",
        });
      }
      throw new Error(`unexpected fetch: ${url.toString()}`);
    }) as typeof fetch;

    await expect(getDeusCloudSessionStatus()).resolves.toMatchObject({
      signedIn: true,
      accountId: "user_test",
    });
    // Presented the stored token; WorkOS rotates, so the new one must be kept.
    expect(refreshBody).toMatchObject({ refresh_token: "refresh-v1" });

    // Second read uses the ROTATED token — proof the new one was persisted.
    await expect(getStoredDeusCloudSessionToken()).resolves.toBe("session-v2");
  });

  it("does not re-refresh on every read when the token's own lifetime is short", async () => {
    // A 60s token is permanently inside the absolute 6h window. Without a
    // floor, EVERY session read becomes a network round-trip — and every
    // settings render blocks on one.
    await signIn(60);

    let refreshes = 0;
    global.fetch = vi.fn(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/auth/desktop/refresh") {
        refreshes += 1;
        return Response.json({
          session_token: `session-v${refreshes + 1}`,
          token_type: "Bearer",
          expires_in_seconds: 60,
          account_id: "user_test",
          refresh_token: `refresh-v${refreshes + 1}`,
        });
      }
      throw new Error(`unexpected fetch: ${url.toString()}`);
    }) as typeof fetch;

    await getDeusCloudSessionStatus();
    await getDeusCloudSessionStatus();
    await getStoredDeusCloudSessionToken();

    expect(refreshes).toBe(1);
  });

  it("signs out only when the refresh token is actually rejected (401)", async () => {
    await signIn(60);
    global.fetch = vi.fn(async () => new Response(null, { status: 401 })) as typeof fetch;
    await expect(getDeusCloudSessionStatus()).resolves.toMatchObject({ signedIn: false });
  });

  it("keeps a still-valid session when refresh fails transiently", async () => {
    await signIn(60);
    // 503 = the worker is misconfigured, not "your session is bad". Discarding
    // a good session here would sign the user out for a server-side problem.
    global.fetch = vi.fn(async () => new Response(null, { status: 503 })) as typeof fetch;
    await expect(getDeusCloudSessionStatus()).resolves.toMatchObject({
      signedIn: true,
      accountId: "user_test",
    });
  });
});

describe("desktop Deus Cloud auth flow", () => {
  it("opens WorkOS with PKCE, handles callback, and stores the Deus Cloud session", async () => {
    let exchangedBody: Record<string, unknown> | null = null;
    global.fetch = vi.fn(async (input, init) => {
      const url = new URL(String(input));

      if (url.pathname === "/auth/desktop/config") {
        return Response.json({
          authorization_endpoint: "https://api.workos.test/user_management/authorize",
          client_id: "client_test",
          provider: "authkit",
          redirect_uri: "http://127.0.0.1:*/auth/callback",
        });
      }

      if (url.hostname === "127.0.0.1") {
        return originalFetch(input, init);
      }

      if (url.pathname === "/auth/desktop/exchange") {
        exchangedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({
          session_token: "deus-session-token",
          token_type: "Bearer",
          expires_in_seconds: 3600,
          account_id: "user_test",
        });
      }

      throw new Error(`unexpected fetch: ${url.toString()}`);
    }) as typeof fetch;

    const loginResult = startDeusCloudLogin();
    await vi.waitFor(() => expect(electronMocks.openExternal).toHaveBeenCalledTimes(1));

    const loginUrl = new URL(electronMocks.openExternal.mock.calls[0]?.[0] as string);
    expect(loginUrl.origin).toBe("https://api.workos.test");
    expect(loginUrl.pathname).toBe("/user_management/authorize");
    expect(loginUrl.searchParams.get("response_type")).toBe("code");
    expect(loginUrl.searchParams.get("client_id")).toBe("client_test");
    const redirectUri = loginUrl.searchParams.get("redirect_uri");
    expect(redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
    expect(loginUrl.searchParams.get("provider")).toBe("authkit");
    expect(loginUrl.searchParams.get("code_challenge_method")).toBe("S256");

    const state = loginUrl.searchParams.get("state");
    expect(state).toBeTruthy();

    const callbackUrl = new URL(redirectUri ?? "");
    callbackUrl.searchParams.set("code", "workos-code");
    callbackUrl.searchParams.set("state", state ?? "");
    await expect(originalFetch(callbackUrl)).resolves.toMatchObject({ status: 200 });

    await expect(loginResult).resolves.toMatchObject({
      success: true,
      session: {
        signedIn: true,
        accountId: "user_test",
        tokenType: "Bearer",
        cloudUrl: "https://cloud.test",
      },
    });

    expect(exchangedBody).toMatchObject({
      code: "workos-code",
      code_verifier: expect.stringMatching(/^[A-Za-z0-9._~-]{43,128}$/),
    });
    await expect(getDeusCloudSessionStatus()).resolves.toMatchObject({
      signedIn: true,
      accountId: "user_test",
    });
    expect(electronMocks.sentEvents).toContainEqual({
      channel: "deus_cloud:changed",
      payload: expect.objectContaining({ signedIn: true, accountId: "user_test" }),
    });

    await expect(signOutDeusCloud()).resolves.toMatchObject({
      success: true,
      session: { signedIn: false },
    });
  });

  it("rejects overlapping sign-in attempts while login setup is pending", async () => {
    process.env.DEUS_MACHINE_CLOUD_URL = "https://cloud.test/deus";
    let resolveConfig: (response: Response) => void = () => {};
    const configResponse = new Promise<Response>((resolve) => {
      resolveConfig = resolve;
    });

    global.fetch = vi.fn(async (input, init) => {
      const url = new URL(String(input));

      if (url.pathname === "/deus/auth/desktop/config") {
        return configResponse;
      }

      if (url.hostname === "127.0.0.1") {
        return originalFetch(input, init);
      }

      if (url.pathname === "/deus/auth/desktop/exchange") {
        return Response.json({
          session_token: "deus-session-token",
          token_type: "Bearer",
          expires_in_seconds: 3600,
          account_id: "user_test",
        });
      }

      throw new Error(`unexpected fetch: ${url.toString()}`);
    }) as typeof fetch;

    const firstLogin = startDeusCloudLogin();
    await vi.waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1));

    await expect(startDeusCloudLogin()).rejects.toThrow(
      "Sign-in is already in progress. Finish it in your browser or cancel it in Deus."
    );

    resolveConfig(
      Response.json({
        authorization_endpoint: "https://api.workos.test/user_management/authorize",
        client_id: "client_test",
        provider: "authkit",
        redirect_uri: "http://127.0.0.1:*/auth/callback",
      })
    );

    await vi.waitFor(() => expect(electronMocks.openExternal).toHaveBeenCalledTimes(1));
    const loginUrl = new URL(electronMocks.openExternal.mock.calls[0]?.[0] as string);
    const redirectUri = loginUrl.searchParams.get("redirect_uri");
    const state = loginUrl.searchParams.get("state");
    const callbackUrl = new URL(redirectUri ?? "");
    callbackUrl.searchParams.set("code", "workos-code");
    callbackUrl.searchParams.set("state", state ?? "");
    await expect(originalFetch(callbackUrl)).resolves.toMatchObject({ status: 200 });

    await expect(firstLogin).resolves.toMatchObject({
      success: true,
      session: {
        signedIn: true,
        accountId: "user_test",
        cloudUrl: "https://cloud.test/deus",
      },
    });
  });

  it("cancels an in-flight browser login when signing out", async () => {
    global.fetch = vi.fn(async (input, init) => {
      const url = new URL(String(input));

      if (url.pathname === "/auth/desktop/config") {
        return Response.json({
          authorization_endpoint: "https://api.workos.test/user_management/authorize",
          client_id: "client_test",
          provider: "authkit",
          redirect_uri: "http://127.0.0.1:*/auth/callback",
        });
      }

      if (url.hostname === "127.0.0.1") {
        return originalFetch(input, init);
      }

      if (url.pathname === "/auth/desktop/exchange") {
        return Response.json({
          session_token: "deus-session-token",
          token_type: "Bearer",
          expires_in_seconds: 3600,
          account_id: "user_test",
        });
      }

      throw new Error(`unexpected fetch: ${url.toString()}`);
    }) as typeof fetch;

    const loginResult = startDeusCloudLogin().catch((error) => error as Error);
    await vi.waitFor(() => expect(electronMocks.openExternal).toHaveBeenCalledTimes(1));

    await expect(signOutDeusCloud()).resolves.toMatchObject({
      success: true,
      session: { signedIn: false },
    });
    await expect(loginResult).resolves.toMatchObject({
      message: "Deus Cloud sign-in was cancelled",
    });
    await expect(getDeusCloudSessionStatus()).resolves.toMatchObject({ signedIn: false });
  });

  it("rejects invalid desktop exchange responses before storing a session", async () => {
    global.fetch = vi.fn(async (input, init) => {
      const url = new URL(String(input));

      if (url.pathname === "/auth/desktop/config") {
        return Response.json({
          authorization_endpoint: "https://api.workos.test/user_management/authorize",
          client_id: "client_test",
          provider: "authkit",
          redirect_uri: "http://127.0.0.1:*/auth/callback",
        });
      }

      if (url.hostname === "127.0.0.1") {
        return originalFetch(input, init);
      }

      if (url.pathname === "/auth/desktop/exchange") {
        return Response.json({
          session_token: "",
          token_type: "Bearer",
          expires_in_seconds: 0,
          account_id: "",
        });
      }

      throw new Error(`unexpected fetch: ${url.toString()}`);
    }) as typeof fetch;

    const loginResult = startDeusCloudLogin().catch((error) => error as Error);
    await vi.waitFor(() => expect(electronMocks.openExternal).toHaveBeenCalledTimes(1));

    const loginUrl = new URL(electronMocks.openExternal.mock.calls[0]?.[0] as string);
    const callbackUrl = new URL(loginUrl.searchParams.get("redirect_uri") ?? "");
    callbackUrl.searchParams.set("code", "workos-code");
    callbackUrl.searchParams.set("state", loginUrl.searchParams.get("state") ?? "");
    await expect(originalFetch(callbackUrl)).resolves.toMatchObject({ status: 200 });

    await expect(loginResult).resolves.toMatchObject({
      message: "Deus couldn't verify this sign-in. Start again from the app.",
    });
    await expect(getDeusCloudSessionStatus()).resolves.toMatchObject({ signedIn: false });
  });
});

describe("device keys of a session that ended", () => {
  /**
   * One scripted cloud, platform and backend. Each sign-in exchanges for the next
   * session (`session-1`, `session-2`); a mint answers with a key named after the
   * session that asked, and is held open for the sessions in `holdFor`.
   */
  function scriptedCloud() {
    const script = {
      exchanges: 0,
      holdFor: new Set<string>(),
      release: new Map<string, () => void>(),
      mintedKeyIds: [] as string[],
      revokedKeyIds: [] as string[],
      pushes: [] as Array<{ orgKeys: Record<string, string> }>,
    };
    process.env.DEUS_BACKEND_PORT = "51999";
    setBackendAuthToken("local-token");
    global.fetch = vi.fn(async (input, init) => {
      const url = new URL(String(input));
      const bearer = String(
        (init?.headers as Record<string, string> | undefined)?.authorization ?? ""
      ).replace(/^Bearer /, "");
      if (url.pathname === "/api/settings/cloud/credentials") {
        script.pushes.push(JSON.parse(String(init?.body)));
        return Response.json({ ok: true });
      }
      if (url.hostname === "127.0.0.1") return originalFetch(input, init);
      if (url.pathname === "/auth/desktop/config") {
        return Response.json({
          authorization_endpoint: "https://api.workos.test/user_management/authorize",
          client_id: "client_test",
          provider: "authkit",
          redirect_uri: "http://127.0.0.1:*/auth/callback",
        });
      }
      if (url.pathname === "/auth/desktop/exchange") {
        script.exchanges += 1;
        return Response.json({
          session_token: `session-${script.exchanges}`,
          token_type: "Bearer",
          expires_in_seconds: 24 * 60 * 60,
          account_id: "user_test",
          refresh_token: `refresh-${script.exchanges}`,
        });
      }
      if (url.pathname === "/auth/desktop/refresh") return new Response(null, { status: 401 });
      if (url.pathname === "/me") return Response.json({ account: { name: "Ada" } });
      if (url.pathname === "/orgs") return Response.json({ items: [{ id: "org_1" }] });
      if (url.pathname === "/secrets") return Response.json({ items: [] });
      const revoke = url.pathname.match(/\/api-keys\/([^/]+)$/);
      if (revoke && init?.method === "DELETE") {
        script.revokedKeyIds.push(revoke[1]);
        return Response.json({ ok: true });
      }
      if (url.pathname.endsWith("/api-keys") && init?.method === "POST") {
        const minted = () => {
          script.mintedKeyIds.push(`key_${bearer}`);
          return Response.json(
            { id: `key_${bearer}`, key: `agnt_sk_${bearer}`, label: "deus-desktop mac" },
            { status: 201 }
          );
        };
        if (!script.holdFor.has(bearer)) return minted();
        return new Promise<Response>((resolve) =>
          script.release.set(bearer, () => resolve(minted()))
        );
      }
      throw new Error(`unexpected fetch: ${url.toString()}`);
    }) as typeof fetch;
    return script;
  }

  async function signIn(): Promise<void> {
    const opened = electronMocks.openExternal.mock.calls.length;
    const login = startDeusCloudLogin();
    await vi.waitFor(() => expect(electronMocks.openExternal).toHaveBeenCalledTimes(opened + 1));
    const loginUrl = new URL(electronMocks.openExternal.mock.calls[opened]?.[0] as string);
    const callbackUrl = new URL(loginUrl.searchParams.get("redirect_uri") ?? "");
    callbackUrl.searchParams.set("code", "workos-code");
    callbackUrl.searchParams.set("state", loginUrl.searchParams.get("state") ?? "");
    await originalFetch(callbackUrl);
    await expect(login).resolves.toMatchObject({ success: true });
  }

  /** Let background work that has nothing left to wait on finish. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

  it("a first sign-in's provisioning that ends last leaves the next sign-in's keys alone", async () => {
    const script = scriptedCloud();
    script.holdFor.add("session-1");

    await signIn();
    await vi.waitFor(() => expect(script.release.has("session-1")).toBe(true));
    await signOutDeusCloud();
    await signIn();
    await vi.waitFor(() =>
      expect(script.pushes.some((push) => push.orgKeys.org_1 === "agnt_sk_session-2")).toBe(true)
    );

    script.release.get("session-1")?.();
    await vi.waitFor(() => expect(script.revokedKeyIds).toContain("key_session-1"));
    await settle();

    expect(await listOrgKeys()).toMatchObject([{ orgId: "org_1", keyId: "key_session-2" }]);
    expect(script.revokedKeyIds).not.toContain("key_session-2");
    expect(script.pushes.at(-1)?.orgKeys).toEqual({ org_1: "agnt_sk_session-2" });
  });

  it("a sign-out while sign-in's provisioning reads the session token leaves no key", async () => {
    const script = scriptedCloud();
    fileReads.holdNextSessionRead = true;

    await signIn();
    // Provisioning has read the session file and is held before it returns the token.
    await vi.waitFor(() => expect(fileReads.held).not.toBeNull());
    await signOutDeusCloud();

    fileReads.held?.();
    fileReads.held = null;
    await settle();

    expect(await listOrgKeys()).toEqual([]);
    expect(script.pushes.every((push) => Object.keys(push.orgKeys).length === 0)).toBe(true);
    for (const keyId of script.mintedKeyIds) expect(script.revokedKeyIds).toContain(keyId);
  });

  it("a session the server revokes ends a mint in flight: nothing stored, nothing pushed", async () => {
    const script = scriptedCloud();
    // Registers the session-revoked handler, as the app does at startup.
    provisionAtStartup(async () => null, "https://cloud.test");
    script.holdFor.add("session-1");

    await signIn();
    await vi.waitFor(() => expect(script.release.has("session-1")).toBe(true));

    // A day later the refresh is refused: the server revoked the session.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
    try {
      await expect(getDeusCloudSessionStatus()).resolves.toMatchObject({ signedIn: false });
    } finally {
      vi.useRealTimers();
    }

    script.release.get("session-1")?.();
    await vi.waitFor(() => expect(script.revokedKeyIds).toContain("key_session-1"));
    await settle();

    expect(await listOrgKeys()).toEqual([]);
    expect(script.pushes.every((push) => Object.keys(push.orgKeys).length === 0)).toBe(true);
  });
});

describe("desktop login URL broadcast and cancellation", () => {
  function mockAuthConfig() {
    global.fetch = vi.fn(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/auth/desktop/config") {
        return Response.json({
          authorization_endpoint: "https://api.workos.test/user_management/authorize",
          client_id: "client_test",
          provider: "authkit",
          redirect_uri: "http://127.0.0.1:*/auth/callback",
        });
      }
      if (url.hostname === "127.0.0.1") return originalFetch(input, init);
      throw new Error(`unexpected fetch: ${url.toString()}`);
    }) as typeof fetch;
  }

  it("broadcasts the login URL before opening the browser and clears it on cancel", async () => {
    mockAuthConfig();

    const login = startDeusCloudLogin();
    await vi.waitFor(() => expect(electronMocks.openExternal).toHaveBeenCalledTimes(1));

    const openedUrl = electronMocks.openExternal.mock.calls[0]?.[0] as string;
    expect(electronMocks.sentEvents).toContainEqual({
      channel: "deus_cloud:login_url",
      payload: openedUrl,
    });

    await cancelDeusCloudLogin();
    await expect(login).resolves.toMatchObject({
      success: false,
      cancelled: true,
      session: { signedIn: false },
    });

    expect(electronMocks.sentEvents.at(-1)).toEqual({
      channel: "deus_cloud:login_url",
      payload: null,
    });

    // A fresh login can start cleanly after cancellation.
    const secondLogin = startDeusCloudLogin();
    await vi.waitFor(() => expect(electronMocks.openExternal).toHaveBeenCalledTimes(2));
    await cancelDeusCloudLogin();
    await expect(secondLogin).resolves.toMatchObject({ success: false, cancelled: true });
  });

  it("cancelling during callback server startup does not emit an unhandled rejection", async () => {
    mockAuthConfig();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const login = startDeusCloudLogin();
      await cancelDeusCloudLogin();
      await expect(login).resolves.toMatchObject({
        success: false,
        cancelled: true,
        session: { signedIn: false },
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("does not persist, broadcast, or provision when cancelled during enrichWithCredentialStatus", async () => {
    let minted = 0;
    global.fetch = vi.fn(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/auth/desktop/config") {
        return Response.json({
          authorization_endpoint: "https://api.workos.test/user_management/authorize",
          client_id: "client_test",
          provider: "authkit",
          redirect_uri: "http://127.0.0.1:*/auth/callback",
        });
      }
      if (url.hostname === "127.0.0.1") return originalFetch(input, init);
      if (url.pathname === "/auth/desktop/exchange") {
        return Response.json({
          session_token: "stale-session-token",
          token_type: "Bearer",
          expires_in_seconds: 3600,
          account_id: "user_stale",
        });
      }
      if (url.pathname === "/me") return Response.json({ account: { name: "Stale" } });
      if (url.pathname === "/orgs") {
        minted += 1;
        return Response.json({ items: [] });
      }
      throw new Error(`unexpected fetch: ${url.toString()}`);
    }) as typeof fetch;

    fileReads.holdNextCredentialsRead = true;
    const login = startDeusCloudLogin();
    await vi.waitFor(() => expect(electronMocks.openExternal).toHaveBeenCalledTimes(1));
    const loginUrl = new URL(electronMocks.openExternal.mock.calls[0]?.[0] as string);
    const callbackUrl = new URL(loginUrl.searchParams.get("redirect_uri") ?? "");
    callbackUrl.searchParams.set("code", "workos-code");
    callbackUrl.searchParams.set("state", loginUrl.searchParams.get("state") ?? "");
    await originalFetch(callbackUrl);

    await vi.waitFor(() => expect(fileReads.heldCredentialsRead).not.toBeNull());
    await cancelDeusCloudLogin();
    await expect(login).resolves.toMatchObject({ success: false, cancelled: true });

    fileReads.heldCredentialsRead?.();
    fileReads.heldCredentialsRead = null;
    await new Promise((resolve) => setTimeout(resolve, 50));

    await expect(getDeusCloudSessionStatus()).resolves.toMatchObject({ signedIn: false });
    expect(
      electronMocks.sentEvents.filter(
        (event) =>
          event.channel === "deus_cloud:changed" &&
          (event.payload as { signedIn?: boolean }).signedIn === true
      )
    ).toEqual([]);
    expect(minted).toBe(0);
  });

  it("rolls back a cancelled session write without deleting a newer login's session", async () => {
    let exchangeCount = 0;
    let orgChecks = 0;
    global.fetch = vi.fn(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/auth/desktop/config") {
        return Response.json({
          authorization_endpoint: "https://api.workos.test/user_management/authorize",
          client_id: "client_test",
          provider: "authkit",
          redirect_uri: "http://127.0.0.1:*/auth/callback",
        });
      }
      if (url.hostname === "127.0.0.1") return originalFetch(input, init);
      if (url.pathname === "/auth/desktop/exchange") {
        exchangeCount += 1;
        return Response.json({
          session_token: `session-${exchangeCount}`,
          token_type: "Bearer",
          expires_in_seconds: 3600,
          account_id: `user_${exchangeCount}`,
        });
      }
      if (url.pathname === "/me")
        return Response.json({ account: { name: `User ${exchangeCount}` } });
      if (url.pathname === "/orgs") {
        orgChecks += 1;
        return Response.json({ items: [] });
      }
      throw new Error(`unexpected fetch: ${url.toString()}`);
    }) as typeof fetch;

    fileReads.holdNextSessionWrite = true;
    const firstLogin = startDeusCloudLogin();
    await vi.waitFor(() => expect(electronMocks.openExternal).toHaveBeenCalledTimes(1));
    const firstUrl = new URL(electronMocks.openExternal.mock.calls[0]?.[0] as string);
    const firstCallback = new URL(firstUrl.searchParams.get("redirect_uri") ?? "");
    firstCallback.searchParams.set("code", "code-1");
    firstCallback.searchParams.set("state", firstUrl.searchParams.get("state") ?? "");
    await originalFetch(firstCallback);

    await vi.waitFor(() => expect(fileReads.heldSessionWrite).not.toBeNull());
    await cancelDeusCloudLogin();
    await expect(firstLogin).resolves.toMatchObject({ success: false, cancelled: true });

    // Start a second login while the cancelled first login's write is still paused.
    const secondLogin = startDeusCloudLogin();
    await vi.waitFor(() => expect(electronMocks.openExternal).toHaveBeenCalledTimes(2));
    const secondUrl = new URL(electronMocks.openExternal.mock.calls[1]?.[0] as string);
    const secondCallback = new URL(secondUrl.searchParams.get("redirect_uri") ?? "");
    secondCallback.searchParams.set("code", "code-2");
    secondCallback.searchParams.set("state", secondUrl.searchParams.get("state") ?? "");
    await originalFetch(secondCallback);

    // Release the paused write from the cancelled first login.
    fileReads.heldSessionWrite?.();
    fileReads.heldSessionWrite = null;

    await expect(secondLogin).resolves.toMatchObject({
      success: true,
      session: { signedIn: true, accountId: "user_2" },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    await expect(getDeusCloudSessionStatus()).resolves.toMatchObject({
      signedIn: true,
      accountId: "user_2",
    });
    await expect(getStoredDeusCloudSessionToken()).resolves.toBe("session-2");
    const signedInBroadcasts = electronMocks.sentEvents
      .filter((event) => event.channel === "deus_cloud:changed")
      .map((event) => (event.payload as { accountId?: string | null }).accountId);
    expect(signedInBroadcasts).not.toContain("user_1");
    expect(signedInBroadcasts).toContain("user_2");
    expect(orgChecks).toBe(1);
  });

  it("preserves the existing session when a replacement login is cancelled mid-write, while sign-out still clears it", async () => {
    let exchangeCount = 0;
    global.fetch = vi.fn(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/auth/desktop/config") {
        return Response.json({
          authorization_endpoint: "https://api.workos.test/user_management/authorize",
          client_id: "client_test",
          provider: "authkit",
          redirect_uri: "http://127.0.0.1:*/auth/callback",
        });
      }
      if (url.hostname === "127.0.0.1") return originalFetch(input, init);
      if (url.pathname === "/auth/desktop/exchange") {
        exchangeCount += 1;
        return Response.json({
          session_token: `session-${exchangeCount}`,
          token_type: "Bearer",
          expires_in_seconds: 3600,
          account_id: `user_${exchangeCount}`,
        });
      }
      if (url.pathname === "/me")
        return Response.json({ account: { name: `User ${exchangeCount}` } });
      if (url.pathname === "/orgs") return Response.json({ items: [] });
      throw new Error(`unexpected fetch: ${url.toString()}`);
    }) as typeof fetch;

    // 1. Establish session A (user_1).
    const firstLogin = startDeusCloudLogin();
    await vi.waitFor(() => expect(electronMocks.openExternal).toHaveBeenCalledTimes(1));
    const firstUrl = new URL(electronMocks.openExternal.mock.calls[0]?.[0] as string);
    const firstCallback = new URL(firstUrl.searchParams.get("redirect_uri") ?? "");
    firstCallback.searchParams.set("code", "code-1");
    firstCallback.searchParams.set("state", firstUrl.searchParams.get("state") ?? "");
    await originalFetch(firstCallback);
    await expect(firstLogin).resolves.toMatchObject({
      success: true,
      session: { signedIn: true, accountId: "user_1" },
    });

    // 2. Start replacement login B (user_2), pause mid-write, then cancel it.
    fileReads.holdNextSessionWrite = true;
    const replacementLogin = startDeusCloudLogin();
    await vi.waitFor(() => expect(electronMocks.openExternal).toHaveBeenCalledTimes(2));
    const secondUrl = new URL(electronMocks.openExternal.mock.calls[1]?.[0] as string);
    const secondCallback = new URL(secondUrl.searchParams.get("redirect_uri") ?? "");
    secondCallback.searchParams.set("code", "code-2");
    secondCallback.searchParams.set("state", secondUrl.searchParams.get("state") ?? "");
    await originalFetch(secondCallback);

    await vi.waitFor(() => expect(fileReads.heldSessionWrite).not.toBeNull());
    await cancelDeusCloudLogin();
    await expect(replacementLogin).resolves.toMatchObject({ success: false, cancelled: true });

    // Release the paused write from the cancelled replacement login.
    fileReads.heldSessionWrite?.();
    fileReads.heldSessionWrite = null;
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Session A (user_1) must be restored rather than wiped.
    await expect(getDeusCloudSessionStatus()).resolves.toMatchObject({
      signedIn: true,
      accountId: "user_1",
    });
    await expect(getStoredDeusCloudSessionToken()).resolves.toBe("session-1");

    // 3. Explicit sign-out remains authoritative and clears session A.
    await signOutDeusCloud();
    await expect(getDeusCloudSessionStatus()).resolves.toMatchObject({ signedIn: false });
    await expect(getStoredDeusCloudSessionToken()).resolves.toBeNull();
  });
});

describe("proactive background session refresh scheduler", () => {
  async function writeTestSession(opts: {
    sessionToken: string;
    expiresInSeconds: number;
    refreshToken?: string;
  }): Promise<void> {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(
      join(electronMocks.userDataDir, "deus-cloud-session.json"),
      JSON.stringify({
        version: 1,
        accountId: "user_bg",
        accountName: "Ada",
        tokenType: "Bearer",
        expiresAt: new Date(Date.now() + opts.expiresInSeconds * 1000).toISOString(),
        encryptedSessionToken: Buffer.from(opts.sessionToken, "utf8").toString("base64"),
        ...(opts.refreshToken
          ? { encryptedRefreshToken: Buffer.from(opts.refreshToken, "utf8").toString("base64") }
          : {}),
        cloudUrl: "https://cloud.test",
        createdAt: new Date().toISOString(),
      }),
      "utf8"
    );
  }

  it("refreshes a 24h session proactively 6h before expiry and pushes updated credentials", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      vi.setSystemTime(10_000_000);
      await writeTestSession({
        sessionToken: "session-day-1",
        expiresInSeconds: 24 * 60 * 60,
        refreshToken: "refresh-day-1",
      });

      const refreshedNotifications = vi.fn();
      setSessionRefreshedHandler(refreshedNotifications);
      let refreshCount = 0;
      global.fetch = vi.fn(async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/auth/desktop/refresh") {
          refreshCount += 1;
          return Response.json({
            session_token: `session-day-${refreshCount + 1}`,
            token_type: "Bearer",
            expires_in_seconds: 24 * 60 * 60,
            account_id: "user_bg",
            refresh_token: `refresh-day-${refreshCount + 1}`,
          });
        }
        throw new Error(`unexpected fetch: ${url.toString()}`);
      }) as typeof fetch;

      await startSessionRefreshScheduler();
      expect(refreshCount).toBe(0);

      // Just before the 18h mark: still no refresh.
      await vi.advanceTimersByTimeAsync(18 * 60 * 60 * 1000 - 1_000);
      expect(refreshCount).toBe(0);

      // At 18h (6h before 24h expiry): proactively refreshes and notifies backend push handler.
      vi.advanceTimersByTime(1_000);
      await vi.waitFor(() => expect(refreshCount).toBe(1));
      await vi.waitFor(() => expect(refreshedNotifications).toHaveBeenCalledTimes(1));
      expect(await getStoredDeusCloudSessionToken()).toBe("session-day-2");

      // Next cycle arms automatically for another 18h.
      vi.advanceTimersByTime(18 * 60 * 60 * 1000);
      await vi.waitFor(() => expect(refreshCount).toBe(2));
      expect(await getStoredDeusCloudSessionToken()).toBe("session-day-3");
    } finally {
      stopSessionRefreshScheduler();
      vi.useRealTimers();
    }
  });

  it("backs off on transient refresh failures without signing out, then recovers cleanly", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      vi.setSystemTime(20_000_000);
      await writeTestSession({
        sessionToken: "session-initial",
        expiresInSeconds: 24 * 60 * 60,
        refreshToken: "refresh-1",
      });

      let attempts = 0;
      global.fetch = vi.fn(async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/auth/desktop/refresh") {
          attempts += 1;
          if (attempts <= 2) return new Response(null, { status: 503 });
          return Response.json({
            session_token: "session-recovered",
            token_type: "Bearer",
            expires_in_seconds: 24 * 60 * 60,
            account_id: "user_bg",
            refresh_token: "refresh-2",
          });
        }
        throw new Error(`unexpected fetch: ${url.toString()}`);
      }) as typeof fetch;

      await startSessionRefreshScheduler();
      vi.advanceTimersByTime(18 * 60 * 60 * 1000);
      await vi.waitFor(() => expect(attempts).toBe(1));
      // Allow catch/scheduleRefreshRetry microtask to arm the 1-minute retry timer.
      await new Promise((resolve) => setImmediate(resolve));

      // Retry #1 after 1 minute backoff -> still 503.
      vi.advanceTimersByTime(60 * 1000);
      await vi.waitFor(() => expect(attempts).toBe(2));
      await new Promise((resolve) => setImmediate(resolve));

      // Retry #2 uses 2-minute exponential backoff (still 2 attempts at 1m, 3rd at 2m).
      vi.advanceTimersByTime(60 * 1000);
      await new Promise((resolve) => setImmediate(resolve));
      expect(attempts).toBe(2);

      vi.advanceTimersByTime(60 * 1000);
      await vi.waitFor(() => expect(attempts).toBe(3));
      await vi.waitFor(async () =>
        expect(await getStoredDeusCloudSessionToken()).toBe("session-recovered")
      );
    } finally {
      stopSessionRefreshScheduler();
      vi.useRealTimers();
    }
  });

  it("stops background timers cleanly on stopSessionRefreshScheduler and supports forced 401 refresh with a 60s floor", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      vi.setSystemTime(30_000_000);
      await writeTestSession({
        sessionToken: "session-fresh",
        expiresInSeconds: 20 * 60 * 60,
        refreshToken: "refresh-1",
      });

      let refreshes = 0;
      global.fetch = vi.fn(async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/auth/desktop/refresh") {
          refreshes += 1;
          return Response.json({
            session_token: `session-forced-${refreshes}`,
            token_type: "Bearer",
            expires_in_seconds: 24 * 60 * 60,
            account_id: "user_bg",
            refresh_token: `refresh-${refreshes + 1}`,
          });
        }
        throw new Error(`unexpected fetch: ${url.toString()}`);
      }) as typeof fetch;

      // Forced refresh (backend got 401) renews even when not inside the 6h window.
      await expect(refreshDeusCloudSession({ force: true })).resolves.toEqual({
        token: "session-forced-1",
        refreshed: true,
      });
      // Immediate second forced refresh hits the 60s floor and does not storm WorkOS.
      await expect(refreshDeusCloudSession({ force: true })).resolves.toEqual({
        token: "session-forced-1",
        refreshed: false,
      });
      expect(refreshes).toBe(1);

      // Stopping the scheduler prevents future background refreshes from firing.
      await startSessionRefreshScheduler();
      stopSessionRefreshScheduler();
      vi.advanceTimersByTime(24 * 60 * 60 * 1000);
      await new Promise((resolve) => setImmediate(resolve));
      expect(refreshes).toBe(1);
    } finally {
      stopSessionRefreshScheduler();
      vi.useRealTimers();
    }
  });

  it("does not deadlock when a short-lived (<= 6h) renewed token triggers the backend credential push", async () => {
    await writeTestSession({
      sessionToken: "short-v1",
      expiresInSeconds: 60,
      refreshToken: "refresh-short-1",
    });

    process.env.DEUS_BACKEND_PORT = "51999";
    setBackendAuthToken("short-token-secret");
    // Wire the exact handler provisionAtStartup installs (and also test calling without override).
    setSessionRefreshedHandler(async (renewedToken) => {
      await pushCloudCredentialsToBackend(renewedToken);
      // Even a re-entrant read during the callback must not deadlock on refreshInFlight.
      expect(await getStoredDeusCloudSessionToken()).toBe("short-v2");
    });

    const pushedTokens: Array<string | null> = [];
    global.fetch = vi.fn(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/auth/desktop/refresh") {
        return Response.json({
          session_token: "short-v2",
          token_type: "Bearer",
          expires_in_seconds: 60, // <= 6h window!
          account_id: "user_bg",
          refresh_token: "refresh-short-2",
        });
      }
      if (url.pathname === "/api/settings/cloud/credentials") {
        pushedTokens.push(JSON.parse(String(init?.body)).deusCloudSessionToken);
        return Response.json({ ok: true });
      }
      throw new Error(`unexpected fetch: ${url.toString()}`);
    }) as typeof fetch;

    await expect(refreshDeusCloudSession({ force: true })).resolves.toEqual({
      token: "short-v2",
      refreshed: true,
    });
    expect(pushedTokens).toEqual(["short-v2"]);
  });
});

describe("session revocation logging and desktop notification", () => {
  async function writeSessionFile(opts: {
    sessionToken: string;
    expiresInSeconds: number;
    refreshToken?: string;
    createdAt?: string;
  }): Promise<void> {
    // Clear module refresh-floor state from any previous test before writing directly to disk.
    await signOutDeusCloud();
    electronMocks.notifications = [];
    const { writeFile } = await import("node:fs/promises");
    await writeFile(
      join(electronMocks.userDataDir, "deus-cloud-session.json"),
      JSON.stringify({
        version: 1,
        accountId: "user_revoked",
        accountName: "Ada",
        tokenType: "Bearer",
        expiresAt: new Date(Date.now() + opts.expiresInSeconds * 1000).toISOString(),
        encryptedSessionToken: Buffer.from(opts.sessionToken, "utf8").toString("base64"),
        ...(opts.refreshToken
          ? { encryptedRefreshToken: Buffer.from(opts.refreshToken, "utf8").toString("base64") }
          : {}),
        cloudUrl: "https://cloud.test",
        createdAt: opts.createdAt ?? new Date().toISOString(),
      }),
      "utf8"
    );
  }

  it("logs only allowlisted 401 error codes (never free-form server text), invokes revocation handler, and shows one clickable desktop notification", async () => {
    await writeSessionFile({
      sessionToken: "secret-session-jwt",
      expiresInSeconds: 60,
      refreshToken: "secret-refresh-token",
    });

    const revoked = vi.fn();
    setSessionRevokedHandler(revoked);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      global.fetch = vi.fn(async () =>
        Response.json(
          {
            error: "INVALID_GRANT",
            message: "Maximum session length exceeded for opaque_tok_9876543210",
            error_description: "secret_echo_xyz",
            refresh_token: "leaked-refresh-secret",
            session_token: "leaked-session-secret",
          },
          { status: 401 }
        )
      ) as typeof fetch;

      await expect(getDeusCloudSessionStatus()).resolves.toMatchObject({ signedIn: false });
      expect(revoked).toHaveBeenCalledTimes(1);

      const logged = errorSpy.mock.calls.map((args) => String(args[0])).join("\n");
      expect(logged).toContain(
        "[deus-cloud] session refresh rejected (401: invalid_grant); signing out locally"
      );
      expect(logged).not.toContain("opaque_tok_9876543210");
      expect(logged).not.toContain("secret_echo_xyz");
      expect(logged).not.toContain("Maximum session length exceeded");
      expect(logged).not.toContain("secret-refresh-token");
      expect(logged).not.toContain("secret-session-jwt");
      expect(logged).not.toContain("leaked-refresh-secret");
      expect(logged).not.toContain("leaked-session-secret");
      expect(getRecentMainProcessLines(20)).toContain(
        "session refresh rejected (401: invalid_grant)"
      );

      expect(electronMocks.notifications).toHaveLength(1);
      const [note] = electronMocks.notifications;
      expect(note.title).toBe("Deus Cloud session expired");
      expect(note.body).toBe(
        "Your Deus Cloud session expired. Sign back in to continue using Deus Cloud."
      );
      expect(note.show).toHaveBeenCalledTimes(1);

      // Clicking the notification focuses and restores the main window.
      electronMocks.windowMinimized = true;
      note.handlers.get("click")?.();
      expect(electronMocks.appFocus).toHaveBeenCalledWith({ steal: true });
      expect(electronMocks.windowRestore).toHaveBeenCalledTimes(1);
      expect(electronMocks.windowShow).toHaveBeenCalledTimes(1);
      expect(electronMocks.windowFocus).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("drops unknown 401 error codes so opaque server strings never reach main.log", async () => {
    await writeSessionFile({
      sessionToken: "secret-session-jwt",
      expiresInSeconds: 60,
      refreshToken: "secret-refresh-token",
    });

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      global.fetch = vi.fn(async () =>
        Response.json(
          {
            error: "rt_opaque_token_12345",
            message: "echoed_secret_body",
          },
          { status: 401 }
        )
      ) as typeof fetch;

      await expect(getDeusCloudSessionStatus()).resolves.toMatchObject({ signedIn: false });

      const logged = errorSpy.mock.calls.map((args) => String(args[0])).join("\n");
      expect(logged).toContain("[deus-cloud] session refresh rejected (401); signing out locally");
      expect(logged).not.toContain("rt_opaque_token_12345");
      expect(logged).not.toContain("echoed_secret_body");
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("ignores a stale 401 refresh that resolves after explicit sign-out and a replacement login", async () => {
    await writeSessionFile({
      sessionToken: "session-old",
      expiresInSeconds: 20 * 60 * 60,
      refreshToken: "refresh-old",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    const revoked = vi.fn();
    setSessionRevokedHandler(revoked);

    let resolveStaleRefresh!: (response: Response) => void;
    let refreshStarted!: () => void;
    const staleRefreshStarted = new Promise<void>((resolve) => (refreshStarted = resolve));

    global.fetch = vi.fn(async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === "127.0.0.1") return originalFetch(input, init);
      if (url.pathname === "/auth/desktop/refresh") {
        refreshStarted();
        return new Promise<Response>((resolve) => {
          resolveStaleRefresh = resolve;
        });
      }
      if (url.pathname === "/auth/desktop/config") {
        return Response.json({
          authorization_endpoint: "https://api.workos.test/user_management/authorize",
          client_id: "client_test",
          provider: "authkit",
          redirect_uri: "http://127.0.0.1:*/auth/callback",
        });
      }
      if (url.pathname === "/auth/desktop/exchange") {
        return Response.json({
          session_token: "session-replacement",
          token_type: "Bearer",
          expires_in_seconds: 24 * 60 * 60,
          account_id: "user_replacement",
          refresh_token: "refresh-replacement",
        });
      }
      if (url.pathname === "/me") {
        return Response.json({ account: { name: "Grace", email: "grace@example.com" } });
      }
      if (url.pathname === "/orgs") return Response.json({ items: [] });
      throw new Error(`unexpected fetch: ${url.toString()}`);
    }) as typeof fetch;

    // 1. Start a forced refresh for the old session and hold it in flight.
    const staleRefresh = refreshDeusCloudSession({ force: true });
    await staleRefreshStarted;

    // 2. Explicit sign-out followed by a brand-new sign-in.
    await signOutDeusCloud();
    const login = startDeusCloudLogin();
    await vi.waitFor(() => expect(electronMocks.openExternal).toHaveBeenCalledTimes(1));
    const loginUrl = new URL(electronMocks.openExternal.mock.calls[0]?.[0] as string);
    const callbackUrl = new URL(loginUrl.searchParams.get("redirect_uri") ?? "");
    callbackUrl.searchParams.set("code", "workos-code");
    callbackUrl.searchParams.set("state", loginUrl.searchParams.get("state") ?? "");
    await originalFetch(callbackUrl);
    await expect(login).resolves.toMatchObject({
      success: true,
      session: { signedIn: true, accountId: "user_replacement" },
    });

    // 3. Original refresh resolves 401 — must NOT delete the replacement session or notify.
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      resolveStaleRefresh(Response.json({ error: "invalid_grant" }, { status: 401 }));
      await expect(staleRefresh).resolves.toEqual({ token: null, refreshed: false });

      await expect(getDeusCloudSessionStatus()).resolves.toMatchObject({
        signedIn: true,
        accountId: "user_replacement",
      });
      await expect(getStoredDeusCloudSessionToken()).resolves.toBe("session-replacement");
      expect(revoked).not.toHaveBeenCalled();
      expect(electronMocks.notifications).toHaveLength(0);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("persists an active session's rotated refresh token even when a pending replacement login is cancelled mid-refresh", async () => {
    await writeSessionFile({
      sessionToken: "session-active-1",
      expiresInSeconds: 20 * 60 * 60,
      refreshToken: "refresh-active-1",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    let resolveRefresh!: (response: Response) => void;
    let refreshStarted!: () => void;
    const inFlightRefresh = new Promise<void>((resolve) => (refreshStarted = resolve));

    global.fetch = vi.fn(async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === "127.0.0.1") return originalFetch(input, init);
      if (url.pathname === "/auth/desktop/refresh") {
        refreshStarted();
        return new Promise<Response>((resolve) => {
          resolveRefresh = resolve;
        });
      }
      if (url.pathname === "/auth/desktop/config") {
        return Response.json({
          authorization_endpoint: "https://api.workos.test/user_management/authorize",
          client_id: "client_test",
          provider: "authkit",
          redirect_uri: "http://127.0.0.1:*/auth/callback",
        });
      }
      throw new Error(`unexpected fetch: ${url.toString()}`);
    }) as typeof fetch;

    // 1. Start a refresh of the currently signed-in session.
    const refresh = refreshDeusCloudSession({ force: true });
    await inFlightRefresh;

    // 2. Start a replacement login and cancel it while the refresh is still in flight.
    const replacementLogin = startDeusCloudLogin();
    await vi.waitFor(() => expect(electronMocks.openExternal).toHaveBeenCalledTimes(1));
    await cancelDeusCloudLogin();
    await expect(replacementLogin).resolves.toMatchObject({ success: false, cancelled: true });

    // 3. The active session's refresh completes with a rotated refresh token.
    resolveRefresh(
      Response.json({
        session_token: "session-active-2",
        token_type: "Bearer",
        expires_in_seconds: 24 * 60 * 60,
        account_id: "user_revoked",
        refresh_token: "refresh-active-2",
      })
    );
    await expect(refresh).resolves.toEqual({ token: "session-active-2", refreshed: true });

    // Verify both the renewed session and rotated refresh token were persisted on disk.
    await expect(getDeusCloudSessionStatus()).resolves.toMatchObject({
      signedIn: true,
      accountId: "user_revoked",
    });
    await expect(getStoredDeusCloudSessionToken()).resolves.toBe("session-active-2");
    const { readFile } = await import("node:fs/promises");
    const persisted = JSON.parse(
      await readFile(join(electronMocks.userDataDir, "deus-cloud-session.json"), "utf8")
    ) as { encryptedRefreshToken?: string };
    expect(Buffer.from(persisted.encryptedRefreshToken ?? "", "base64").toString("utf8")).toBe(
      "refresh-active-2"
    );
  });

  it("logs retiring local credentials honestly when startup revocation clears or fails to clear backend", async () => {
    await writeSessionFile({
      sessionToken: "secret-session-jwt",
      expiresInSeconds: 60,
      refreshToken: "secret-refresh-token",
    });

    process.env.DEUS_BACKEND_PORT = "51999";
    setBackendAuthToken("local-token");

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // Case 1: backend credential clear succeeds (200).
      global.fetch = vi.fn(async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/auth/desktop/refresh") {
          return new Response(null, { status: 401 });
        }
        if (url.pathname === "/api/settings/cloud/credentials") {
          return Response.json({ ok: true });
        }
        throw new Error(`unexpected fetch: ${url.toString()}`);
      }) as typeof fetch;

      provisionAtStartup(async () => null, "https://cloud.test");
      await expect(getDeusCloudSessionStatus()).resolves.toMatchObject({ signedIn: false });

      const okLogs = errorSpy.mock.calls.map((args) => String(args[0])).join("\n");
      expect(okLogs).toContain("[deus-cloud] session refresh rejected (401); signing out locally");
      expect(okLogs).toContain(
        "[deus-cloud] session revoked — retired local device keys and cleared backend credentials"
      );

      // Case 2: backend credential clear fails (503) — must NOT claim backend was cleared.
      errorSpy.mockClear();
      await writeSessionFile({
        sessionToken: "secret-session-jwt-2",
        expiresInSeconds: 60,
        refreshToken: "secret-refresh-token-2",
      });
      global.fetch = vi.fn(async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/auth/desktop/refresh") {
          return new Response(null, { status: 401 });
        }
        if (url.pathname === "/api/settings/cloud/credentials") {
          return new Response(null, { status: 503 });
        }
        throw new Error(`unexpected fetch: ${url.toString()}`);
      }) as typeof fetch;

      await expect(getDeusCloudSessionStatus()).resolves.toMatchObject({ signedIn: false });

      const failLogs = errorSpy.mock.calls.map((args) => String(args[0])).join("\n");
      expect(failLogs).toContain(
        "[deus-cloud] session revoked — retired local device keys (backend credential clear did not complete)"
      );
      expect(failLogs).not.toContain("cleared backend credentials");
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("logs and deduplicates the desktop notification for an expired unrenewable session", async () => {
    await writeSessionFile({
      sessionToken: "legacy-session-token",
      expiresInSeconds: -60,
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    const revoked = vi.fn();
    setSessionRevokedHandler(revoked);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const [status, refreshResult] = await Promise.all([
        getDeusCloudSessionStatus(),
        refreshDeusCloudSession(),
      ]);
      expect(status).toMatchObject({ signedIn: false });
      expect(refreshResult).toEqual({ token: null, refreshed: false });

      const logged = errorSpy.mock.calls.map((args) => String(args[0])).join("\n");
      expect(logged).toContain(
        "[deus-cloud] stored session expired with no refresh token; signing out locally"
      );
      expect(logged).not.toContain("legacy-session-token");
      // Concurrent reads of the same expired session notify at most once.
      expect(electronMocks.notifications).toHaveLength(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("logs when decrypting a corrupt session token fails and clears the file", async () => {
    await writeSessionFile({
      sessionToken: "corrupt-token",
      expiresInSeconds: 24 * 60 * 60,
    });
    electronMocks.failDecrypt = true;

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(getDeusCloudSessionStatus()).resolves.toMatchObject({ signedIn: false });
      const logged = errorSpy.mock.calls.map((args) => String(args[0])).join("\n");
      expect(logged).toContain(
        "[deus-cloud] failed to decrypt stored session token; clearing corrupt session"
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("does not show a desktop notification on explicit signOutDeusCloud, even if refresh returns 401", async () => {
    // 1. Valid session explicit sign-out.
    await writeSessionFile({
      sessionToken: "valid-session",
      expiresInSeconds: 24 * 60 * 60,
      refreshToken: "valid-refresh",
    });
    await expect(signOutDeusCloud()).resolves.toMatchObject({
      success: true,
      session: { signedIn: false },
    });
    expect(electronMocks.notifications).toHaveLength(0);

    // 2. Near-expiry session whose refresh 401s during explicit signOutDeusCloud.
    await writeSessionFile({
      sessionToken: "expiring-session",
      expiresInSeconds: 60,
      refreshToken: "revoked-refresh",
    });
    const fetch401 = vi.fn(async () => new Response(null, { status: 401 }));
    global.fetch = fetch401 as typeof fetch;

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(signOutDeusCloud()).resolves.toMatchObject({
        success: true,
        session: { signedIn: false },
      });
      expect(fetch401).toHaveBeenCalledTimes(1);
      expect(electronMocks.notifications).toHaveLength(0);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("skips creating a notification cleanly when Notification.isSupported() is false", async () => {
    electronMocks.notificationsSupported = false;
    await writeSessionFile({
      sessionToken: "secret-session",
      expiresInSeconds: 60,
      refreshToken: "secret-refresh",
    });
    global.fetch = vi.fn(async () => new Response(null, { status: 401 })) as typeof fetch;

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(getDeusCloudSessionStatus()).resolves.toMatchObject({ signedIn: false });
      expect(electronMocks.notifications).toHaveLength(0);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
