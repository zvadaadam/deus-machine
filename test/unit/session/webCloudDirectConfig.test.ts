import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { getSession } from "@/platform/native/deus-cloud";
import { CLOUD_SESSION_KEY } from "@/platform/ws/cloud-session";
import { applyDeusCloudAuthChange } from "@/shared/api/cloudAuthCache";
import {
  handleWebCloudSessionExpired,
  markWebCloudSignOut,
  readWebCloudSessionBearer,
  redirectToWebCloudLogin,
  resolveAgntBaseUrl,
  resolveDeusCloudUrl,
} from "@/features/session/cloud/webCloudDirectConfig";

// Cache projection has its own suite; these URL/session tests do not boot
// the browser data adapter (and its analytics module) in the Node environment.
vi.mock("@/shared/api/cloudAuthCache", () => ({ applyDeusCloudAuthChange: vi.fn() }));

// Minimal Map-backed Web Storage stand-ins (the suite runs node-env, no DOM).
function makeStorage(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, String(v)),
    removeItem: (k) => void m.delete(k),
    clear: () => m.clear(),
    key: (i) => [...m.keys()][i] ?? null,
    get length() {
      return m.size;
    },
  } as Storage;
}

const APP_URL = "https://deusmachine.ai/w/sess_1";
const win = () => (globalThis as unknown as { window: { location: { href: string } } }).window;

beforeEach(() => {
  vi.stubGlobal("localStorage", makeStorage());
  vi.stubGlobal("sessionStorage", makeStorage());
  // Just enough window for the login redirect (`location.href` assignment).
  vi.stubGlobal("window", {
    location: {
      href: APP_URL,
      origin: "https://deusmachine.ai",
      pathname: "/w/sess_1",
      search: "",
      hash: "",
    },
    history: { replaceState: () => {} },
  });
  vi.stubEnv("VITE_CLOUD_DIRECT", "1");
});
afterEach(async () => {
  // Session expiry resets the auth cache via a dynamic import. Let it finish
  // before removing browser globals or shutting down the Vitest worker.
  await vi.dynamicImportSettled();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe.each([
  ["VITE_DEUS_CLOUD_URL", resolveDeusCloudUrl],
  ["VITE_AGNT_BASE_URL", resolveAgntBaseUrl],
] as const)("%s endpoint", (envKey, resolveUrl) => {
  it("rejects non-loopback HTTP before authenticated web requests can use it", () => {
    vi.stubEnv(envKey, "http://cloud.test");
    expect(() => resolveUrl()).toThrow(/HTTPS/);
  });

  it("supports an explicit local development endpoint", () => {
    vi.stubEnv(envKey, "http://127.0.0.1:5788/");
    expect(resolveUrl()).toBe("http://127.0.0.1:5788");
  });
});

describe("login loop guard", () => {
  it("ignores a late 401 from the previous bearer", async () => {
    localStorage.setItem("deus_cloud_session", "account-B");
    handleWebCloudSessionExpired("account-A");
    expect(await readWebCloudSessionBearer()).toBe("account-B");
    expect(win().location.href).toBe(APP_URL);
  });

  it("a bearer that came back from login and is rejected by agnt does not bounce to login again", async () => {
    // Sign-in redirect starts and plants cooldown.
    expect(redirectToWebCloudLogin()).toBe(true);
    expect(win().location.href).toContain("/auth/login?client=deus-web");

    // The callback hands a token back and the app boots again with it.
    win().location.href = APP_URL;
    localStorage.setItem("deus_cloud_session", "fresh.bearer.jwt");

    // agnt answers 401 to that fresh bearer: drop it and STAY — a redirect
    // here is the login→token→401→login loop.
    handleWebCloudSessionExpired();
    expect(await readWebCloudSessionBearer()).toBeNull();
    expect(win().location.href).toBe(APP_URL);
  });

  it("an ordinary expiry (no recent login) re-authenticates", async () => {
    localStorage.setItem("deus_cloud_session", "old.bearer.jwt");
    handleWebCloudSessionExpired();
    expect(await readWebCloudSessionBearer()).toBeNull();
    expect(win().location.href).toContain("/auth/login?client=deus-web");
  });

  it("clears a stale localStorage bearer before falling back to sessionStorage when localStorage.setItem throws", async () => {
    const { writeCloudSessionBearer, readCloudSessionBearer } =
      await import("@/platform/ws/cloud-session");
    localStorage.setItem("deus_cloud_session", "stale.local.jwt");
    const setItem = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("QuotaExceededError", "QuotaExceededError");
    });
    try {
      writeCloudSessionBearer("fresh.session.jwt");
      expect(localStorage.getItem("deus_cloud_session")).toBeNull();
      expect(sessionStorage.getItem("deus_cloud_session")).toBe("fresh.session.jwt");
      expect(readCloudSessionBearer()).toBe("fresh.session.jwt");
    } finally {
      setItem.mockRestore();
    }
  });
});

describe("the browser's Deus Cloud account in Settings", () => {
  function session(claims: { sub?: string; exp?: number }) {
    localStorage.setItem(CLOUD_SESSION_KEY, "test." + btoa(JSON.stringify(claims)) + ".test");
  }

  it.each([{}, { sub: "" }, { exp: 1 }, { sub: "", exp: 1 }])(
    "clears a bearer without an account once, without leaving Settings (%j)",
    async (claims) => {
      vi.mocked(applyDeusCloudAuthChange).mockClear();
      session(claims);
      await expect(getSession()).resolves.toMatchObject({ signedIn: false, accountId: null });
      expect(localStorage.getItem(CLOUD_SESSION_KEY)).toBeNull();
      await getSession();
      expect(applyDeusCloudAuthChange).toHaveBeenCalledOnce();
      expect(win().location.href).toBe(APP_URL);
    }
  );

  it("shows a valid account hydrated from /me and tears down its expired session just once", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ account: { name: "Ada Lovelace", email: "ada@deusmachine.ai" } })
    );
    vi.stubGlobal("fetch", fetchMock);
    session({ sub: "account" });
    await expect(getSession()).resolves.toMatchObject({
      signedIn: true,
      accountId: "account",
      accountName: "Ada Lovelace",
      accountEmail: "ada@deusmachine.ai",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://cloud.deusmachine.ai/me",
      expect.objectContaining({ headers: { authorization: expect.stringMatching(/^Bearer /) } })
    );
    vi.mocked(applyDeusCloudAuthChange).mockClear();
    session({ sub: "account", exp: 1 });
    await expect(getSession()).resolves.toMatchObject({ signedIn: false });
    expect(localStorage.getItem(CLOUD_SESSION_KEY)).toBeNull();
    await getSession();
    expect(applyDeusCloudAuthChange).toHaveBeenCalledOnce();
  });

  it("degrades gracefully when /me is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("offline")))
    );
    session({ sub: "account-offline" });
    await expect(getSession()).resolves.toMatchObject({
      signedIn: true,
      accountId: "account-offline",
      accountName: null,
      accountEmail: null,
    });
  });
});

// Last on purpose: the sign-out mark is page-lifetime module state.
describe("deliberate sign-out", () => {
  it("does not bounce to login when the cache reset's refetch meets the missing bearer", () => {
    localStorage.setItem("deus_cloud_session", "live.bearer.jwt");
    markWebCloudSignOut();
    localStorage.removeItem("deus_cloud_session");
    // What resetQueries' refetch does next: the adapter reports the bearer gone.
    handleWebCloudSessionExpired();
    expect(win().location.href).toBe(APP_URL);
  });
});
