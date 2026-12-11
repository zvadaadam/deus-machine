import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { pickCloudDirectTokenSource } from "@/features/session/cloud/cloudDirectToken";
import {
  beginWebCloudLogin,
  captureCloudSessionFromFragment,
  readWebCloudSessionBearer,
  isCloudDirectWebMode,
  clearWebCloudSession,
  redirectToWebCloudLogin,
} from "@/features/session/cloud/webCloudDirectConfig";
import { isCloudDirectEnabled } from "@/features/session/cloud/cloudDirectFlag";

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

beforeEach(() => {
  vi.stubGlobal("localStorage", makeStorage());
  vi.stubGlobal("sessionStorage", makeStorage());
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("pickCloudDirectTokenSource", () => {
  it("defaults to the backend seam (a backed build)", () => {
    expect(pickCloudDirectTokenSource()).toBe("backend");
  });

  it("uses the WorkOS web source in a fully Mac-closed web build", () => {
    vi.stubEnv("VITE_CLOUD_DIRECT", "1");
    expect(pickCloudDirectTokenSource()).toBe("workos-web");
  });

  it("honors the localStorage override over the deployment default", () => {
    localStorage.setItem("deus.cloudDirectTokenSource", "backend");
    // The override wins even when the build would otherwise pick web.
    vi.stubEnv("VITE_CLOUD_DIRECT", "1");
    expect(pickCloudDirectTokenSource()).toBe("backend");
  });

  it("ignores a garbage override value", () => {
    localStorage.setItem("deus.cloudDirectTokenSource", "nonsense");
    expect(pickCloudDirectTokenSource()).toBe("backend");
  });
});

describe("isCloudDirectEnabled", () => {
  it("is off by default, on for the dev flag, and IMPLIED by web-direct mode", () => {
    expect(isCloudDirectEnabled()).toBe(false);
    localStorage.setItem("deus.cloudDirect", "1");
    expect(isCloudDirectEnabled()).toBe(true);

    // Web-direct is direct by definition, without needing the render flag set —
    // the bug that left the fully Mac-closed build inert.
    localStorage.removeItem("deus.cloudDirect");
    expect(isCloudDirectEnabled()).toBe(false);
    vi.stubEnv("VITE_CLOUD_DIRECT", "1");
    expect(isCloudDirectEnabled()).toBe(true);
  });
});

describe("isCloudDirectWebMode", () => {
  it("is off by default and on for VITE_CLOUD_DIRECT=1/true", () => {
    expect(isCloudDirectWebMode()).toBe(false);
    vi.stubEnv("VITE_CLOUD_DIRECT", "true");
    expect(isCloudDirectWebMode()).toBe(true);
  });

  it("localStorage override forces the mode on/off over the build flag", () => {
    localStorage.setItem("deus.cloudDirectWeb", "1");
    expect(isCloudDirectWebMode()).toBe(true);
    // Override to OFF beats a build flag that says on.
    localStorage.setItem("deus.cloudDirectWeb", "0");
    vi.stubEnv("VITE_CLOUD_DIRECT", "1");
    expect(isCloudDirectWebMode()).toBe(false);
  });

  it("a relay entry path vetoes web-direct on a production web build", () => {
    vi.stubEnv("VITE_CLOUD_DIRECT", "1");
    vi.stubGlobal("window", {
      location: { pathname: "/s/some-server" },
    } as unknown as Window & typeof globalThis);
    expect(isCloudDirectWebMode()).toBe(false);

    (window as unknown as { location: { pathname: string } }).location.pathname =
      "/connect/some-server";
    expect(isCloudDirectWebMode()).toBe(false);

    // Product paths keep the mode on.
    (window as unknown as { location: { pathname: string } }).location.pathname = "/w/abc";
    expect(isCloudDirectWebMode()).toBe(true);
  });

  it("web-dev (VITE_BACKEND_PORT) exempts the synthetic /s/local path from the veto", () => {
    vi.stubEnv("VITE_BACKEND_PORT", "49770");
    localStorage.setItem("deus.cloudDirectWeb", "1");
    vi.stubGlobal("window", {
      location: { pathname: "/s/local" },
    } as unknown as Window & typeof globalThis);
    // The localhost test rig lives under /s/local — the override must still work.
    expect(isCloudDirectWebMode()).toBe(true);
  });
});

describe("captureCloudSessionFromFragment", () => {
  it("captures a #token= bearer when the echoed login-state nonce matches, marks returning user, and scrubs both", () => {
    const replaceState = vi.fn();
    const doc = { cookie: "" };
    vi.stubGlobal("document", doc as unknown as Document);
    sessionStorage.setItem("deus.cloudLoginState", "nonce-1");
    vi.stubGlobal("window", {
      location: {
        hash: "#token=abc.def.ghi",
        hostname: "deusmachine.ai",
        pathname: "/login",
        search: "?deus_login_state=nonce-1",
      },
      history: { replaceState },
    } as unknown as Window & typeof globalThis);

    expect(captureCloudSessionFromFragment()).toBe(true);
    expect(localStorage.getItem("deus_cloud_session")).toBe("abc.def.ghi");
    expect(sessionStorage.getItem("deus_cloud_session")).toBeNull();
    expect(doc.cookie).toContain("deus_user=1");
    // Credential AND state marker scrubbed from the address bar / history entry.
    expect(replaceState).toHaveBeenCalledWith(null, "", "/login");
    // The nonce is single-use and stays in sessionStorage.
    expect(sessionStorage.getItem("deus.cloudLoginState")).toBeNull();
  });

  it("REJECTS a #token= this tab's login didn't mint (login-CSRF link), still scrubbing it", () => {
    const replaceState = vi.fn();
    const doc = { cookie: "" };
    vi.stubGlobal("document", doc as unknown as Document);
    // No stored nonce — the victim never started a login here.
    vi.stubGlobal("window", {
      location: {
        hash: "#token=attacker.token.here",
        hostname: "deusmachine.ai",
        pathname: "/",
        search: "?deus_login_state=attacker-nonce",
      },
      history: { replaceState },
    } as unknown as Window & typeof globalThis);

    expect(captureCloudSessionFromFragment()).toBe(false);
    expect(localStorage.getItem("deus_cloud_session")).toBeNull();
    expect(sessionStorage.getItem("deus_cloud_session")).toBeNull();
    expect(doc.cookie).toBe("");
    // The hostile token must not linger in the address bar either.
    expect(replaceState).toHaveBeenCalledWith(null, "", "/");
  });

  it("is a no-op when there is no token fragment", () => {
    vi.stubGlobal("window", {
      location: { hash: "", pathname: "/", search: "" },
      history: { replaceState: vi.fn() },
    } as unknown as Window & typeof globalThis);
    expect(captureCloudSessionFromFragment()).toBe(false);
    expect(localStorage.getItem("deus_cloud_session")).toBeNull();
  });
});

describe("readWebCloudSessionBearer / clearWebCloudSession", () => {
  it("round-trips the stored bearer across localStorage and clears both storages", async () => {
    expect(await readWebCloudSessionBearer()).toBeNull();
    localStorage.setItem("deus_cloud_session", "the.jwt.here");
    expect(await readWebCloudSessionBearer()).toBe("the.jwt.here");
    clearWebCloudSession();
    expect(await readWebCloudSessionBearer()).toBeNull();
    expect(localStorage.getItem("deus_cloud_session")).toBeNull();
  });
});

describe("redirectToWebCloudLogin (loop guard)", () => {
  function stubLocation() {
    const loc = { href: "", origin: "https://app.deusmachine.ai", pathname: "/", search: "" };
    vi.stubGlobal("window", { location: loc } as unknown as Window & typeof globalThis);
    return loc;
  }

  it("redirects to the deus-web login once, then holds off within the cooldown", () => {
    const loc = stubLocation();
    expect(redirectToWebCloudLogin("/w/x")).toBe(true);
    expect(loc.href).toContain("cloud.deusmachine.ai/auth/login?client=deus-web");
    expect(loc.href).toContain(encodeURIComponent("https://app.deusmachine.ai/w/x"));

    // A second call right away is the loop-guard case: no redirect.
    loc.href = "";
    expect(redirectToWebCloudLogin("/w/x")).toBe(false);
    expect(loc.href).toBe("");
  });
});

describe("beginWebCloudLogin", () => {
  function stubOrigin(origin = "https://deusmachine.ai") {
    const loc = { href: "", origin, pathname: "/", search: "" };
    vi.stubGlobal("window", { location: loc } as unknown as Window & typeof globalThis);
    return loc;
  }

  it("routes root callbacks through /login so the landing worker never hijacks them", () => {
    const loc = stubOrigin();
    beginWebCloudLogin("/");
    const authUrl = new URL(loc.href);
    const returnTo = new URL(authUrl.searchParams.get("return_to")!);
    expect(returnTo.origin).toBe("https://deusmachine.ai");
    expect(returnTo.pathname).toBe("/login");
    expect(returnTo.searchParams.get("deus_login_state")).toBe(
      sessionStorage.getItem("deus.cloudLoginState")
    );
  });

  it("preserves query params when rewriting root callbacks to /login", () => {
    const loc = stubOrigin();
    beginWebCloudLogin("/?session=chat-1");
    const returnTo = new URL(new URL(loc.href).searchParams.get("return_to")!);
    expect(returnTo.pathname).toBe("/login");
    expect(returnTo.searchParams.get("session")).toBe("chat-1");
    expect(returnTo.searchParams.get("deus_login_state")).toBeTruthy();
  });

  it("keeps non-root return paths intact", () => {
    const loc = stubOrigin();
    beginWebCloudLogin("/connect");
    const returnTo = new URL(new URL(loc.href).searchParams.get("return_to")!);
    expect(returnTo.pathname).toBe("/connect");
    expect(returnTo.searchParams.get("deus_login_state")).toBeTruthy();
  });
});
