import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const electronMocks = vi.hoisted(() => {
  const listeners = new Map<string, Set<() => void>>();
  return {
    userDataDir: "",
    listeners,
    powerMonitor: {
      on: vi.fn((event: string, listener: () => void) => {
        const set = listeners.get(event) ?? new Set();
        set.add(listener);
        listeners.set(event, set);
      }),
      removeListener: vi.fn((event: string, listener: () => void) => {
        listeners.get(event)?.delete(listener);
      }),
    },
    emit(event: string) {
      for (const listener of listeners.get(event) ?? []) listener();
    },
  };
});

vi.mock("electron", () => ({
  app: {
    getPath: () => electronMocks.userDataDir,
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
  powerMonitor: electronMocks.powerMonitor,
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value, "utf8"),
    decryptString: (value: Buffer) => value.toString("utf8"),
  },
  shell: { openExternal: vi.fn() },
}));

import {
  setSessionRefreshedHandler,
  stopSessionRefreshScheduler,
} from "../../../apps/desktop/main/deus-cloud-auth";
import {
  pushCloudCredentialsToBackend,
  setBackendAuthToken,
} from "../../../apps/desktop/main/deus-cloud-provision";
import {
  handleSystemResume,
  startWakeRecovery,
  stopWakeRecovery,
} from "../../../apps/desktop/main/wake-recovery";

const fetchMock = vi.fn();

async function writeSession(opts: {
  sessionToken: string;
  expiresInMs: number;
  refreshToken?: string;
}): Promise<void> {
  const payload = {
    version: 1,
    accountId: "user_wake",
    accountName: "Ada",
    tokenType: "Bearer",
    expiresAt: new Date(Date.now() + opts.expiresInMs).toISOString(),
    encryptedSessionToken: Buffer.from(opts.sessionToken, "utf8").toString("base64"),
    ...(opts.refreshToken
      ? { encryptedRefreshToken: Buffer.from(opts.refreshToken, "utf8").toString("base64") }
      : {}),
    cloudUrl: "https://cloud.test",
    createdAt: new Date().toISOString(),
  };
  await writeFile(
    join(electronMocks.userDataDir, "deus-cloud-session.json"),
    JSON.stringify(payload),
    "utf8"
  );
}

beforeEach(async () => {
  electronMocks.userDataDir = await mkdtemp(join(tmpdir(), "deus-wake-"));
  electronMocks.listeners.clear();
  electronMocks.powerMonitor.on.mockClear();
  electronMocks.powerMonitor.removeListener.mockClear();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("DEUS_MACHINE_CLOUD_URL", "https://cloud.test");
  vi.stubEnv("DEUS_BACKEND_PORT", "51999");
  setBackendAuthToken("wake-spawn-token");
  setSessionRefreshedHandler(async () => {
    await pushCloudCredentialsToBackend();
  });
});

afterEach(async () => {
  stopWakeRecovery();
  stopSessionRefreshScheduler();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(electronMocks.userDataDir, { recursive: true, force: true });
});

describe("system wake recovery", () => {
  it("registers powerMonitor resume on start and unregisters cleanly on stop", () => {
    startWakeRecovery();
    startWakeRecovery(); // idempotent
    expect(electronMocks.powerMonitor.on).toHaveBeenCalledTimes(1);
    expect(electronMocks.powerMonitor.on).toHaveBeenCalledWith("resume", expect.any(Function));
    expect(electronMocks.listeners.get("resume")?.size).toBe(1);

    stopWakeRecovery();
    expect(electronMocks.powerMonitor.removeListener).toHaveBeenCalledTimes(1);
    expect(electronMocks.listeners.get("resume")?.size).toBe(0);
  });

  it("probes the backend relay on resume without refreshing or re-pushing a fresh already-delivered session", async () => {
    await writeSession({
      sessionToken: "fresh-token",
      expiresInMs: 20 * 60 * 60 * 1000,
      refreshToken: "refresh-1",
    });

    fetchMock.mockImplementation(async (input: unknown) => {
      const url = String(input);
      if (url.endsWith("/api/settings/cloud/credentials")) return Response.json({ ok: true });
      if (url.endsWith("/api/relay/probe")) return Response.json({ ok: true, action: "probing" });
      throw new Error(`unexpected fetch: ${url}`);
    });

    // Startup already delivered fresh-token to this backend.
    expect(await pushCloudCredentialsToBackend()).toBe(true);
    fetchMock.mockClear();

    startWakeRecovery();
    electronMocks.emit("resume");

    await vi.waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "http://127.0.0.1:51999/api/relay/probe",
        expect.objectContaining({
          method: "POST",
          headers: { authorization: "Bearer wake-spawn-token" },
        })
      )
    );
    // Neither /auth/desktop/refresh nor /api/settings/cloud/credentials was called needlessly.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("refreshes a near-expiry session and pushes credentials BEFORE probing the relay on resume", async () => {
    await writeSession({
      sessionToken: "old-token",
      expiresInMs: 30 * 60 * 1000, // inside 6h refresh window
      refreshToken: "refresh-1",
    });

    const sequence: string[] = [];
    fetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input));
      sequence.push(url.pathname);
      if (url.pathname === "/auth/desktop/refresh") {
        return Response.json({
          session_token: "renewed-token",
          token_type: "Bearer",
          expires_in_seconds: 24 * 60 * 60,
          account_id: "user_wake",
          refresh_token: "refresh-2",
        });
      }
      if (url.pathname === "/api/settings/cloud/credentials") {
        expect(JSON.parse(String(init?.body)).deusCloudSessionToken).toBe("renewed-token");
        return Response.json({ ok: true });
      }
      if (url.pathname === "/api/relay/probe") {
        return Response.json({ ok: true, action: "probing" });
      }
      throw new Error(`unexpected fetch: ${url.toString()}`);
    });

    await handleSystemResume();

    expect(sequence).toEqual([
      "/auth/desktop/refresh",
      "/api/settings/cloud/credentials",
      "/api/relay/probe",
    ]);
  });

  it("deduplicates overlapping resume triggers so wake never thrashes", async () => {
    await writeSession({
      sessionToken: "fresh-token",
      expiresInMs: 20 * 60 * 60 * 1000,
    });
    fetchMock.mockResolvedValueOnce(Response.json({ ok: true }));
    await pushCloudCredentialsToBackend();
    fetchMock.mockReset();

    let finishProbe!: (response: Response) => void;
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => (finishProbe = resolve)));

    const first = handleSystemResume();
    const second = handleSystemResume();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    finishProbe(Response.json({ ok: true, action: "probing" }));
    await Promise.all([first, second]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
