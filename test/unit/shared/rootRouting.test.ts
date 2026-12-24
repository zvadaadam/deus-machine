import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import {
  LANDING_STATICS,
  decideRootRequest,
  hasLoginCallbackParam,
  hasReturningUserMarker,
} from "../../../apps/landing/src/worker-routing";

describe("decideRootRequest (the deusmachine.ai edge split)", () => {
  it("serves the landing at '/' to a fresh browser, the app to a returning user", () => {
    expect(decideRootRequest("/", null)).toBe("landing");
    expect(decideRootRequest("/", "other=1")).toBe("landing");
    expect(decideRootRequest("/", "deus_user=1")).toBe("app");
    expect(decideRootRequest("/", "a=b; deus_user=1; c=d")).toBe("app");
    // A different cookie whose VALUE contains the marker must not match.
    expect(decideRootRequest("/", "not_deus_user=1")).toBe("landing");
    // A fresh browser completing WorkOS login back to `/` carries `deus_login_state`
    // before `deus_user=1` exists — route it to the app so boot can capture `#token=`.
    expect(decideRootRequest("/", null, "?deus_login_state=nonce-123")).toBe("app");
    expect(decideRootRequest("/", null, "?foo=1&deus_login_state=nonce-123")).toBe("app");
    expect(decideRootRequest("/", null, "?deus_login_state=")).toBe("landing");
    expect(decideRootRequest("/", null, "?other=1")).toBe("landing");
    expect(decideRootRequest("/login", null, "?deus_login_state=nonce-123")).toBe("app");
  });

  it("keeps landing-owned assets and statics with the landing", () => {
    expect(decideRootRequest("/assets/main-Dvwqr5H-.js", null)).toBe("landing");
    expect(decideRootRequest("/favicon.svg", null)).toBe("landing");
    expect(decideRootRequest("/robots.txt", null)).toBe("landing");
    expect(decideRootRequest("/llms.txt", null)).toBe("landing");
    expect(decideRootRequest("/manifest.json", null)).toBe("landing");
    // Framework internals (server fns, dev/HMR surfaces).
    expect(decideRootRequest("/_server/anything", null)).toBe("landing");
    expect(decideRootRequest("/@vite/client", null)).toBe("landing");
  });

  it("lists every file in the landing's public folder, so none goes to the app", () => {
    const files = readdirSync(new URL("../../../apps/landing/public/", import.meta.url));
    expect([...LANDING_STATICS].sort()).toEqual(files.map((file) => `/${file}`).sort());
  });

  it("routes the product — pages, app bundles, app statics — to the app", () => {
    expect(decideRootRequest("/w/01a0421e", "deus_user=1")).toBe("app");
    expect(decideRootRequest("/settings", null)).toBe("app");
    expect(decideRootRequest("/connect/some-server", null)).toBe("app");
    expect(decideRootRequest("/s/some-server", null)).toBe("app");
    expect(decideRootRequest("/app-assets/index-abc.js", null)).toBe("app");
    expect(decideRootRequest("/site.webmanifest", null)).toBe("app");
    expect(decideRootRequest("/apple-touch-icon.png", null)).toBe("app");
  });

  it("favicon.png collides on both sides — the landing's wins by rule", () => {
    expect(decideRootRequest("/favicon.png", "deus_user=1")).toBe("landing");
  });

  it("serves iOS pairing associations from Pages instead of the landing shell", () => {
    expect(decideRootRequest("/.well-known/apple-app-site-association", null)).toBe("app");
    const publicDir = new URL("../../../apps/web/public/", import.meta.url);
    const association = JSON.parse(
      readFileSync(new URL(".well-known/apple-app-site-association", publicDir), "utf8")
    );
    expect(association.applinks.details).toEqual([
      {
        appIDs: ["V3MA6M9H6Q.ai.deusmachine.ios"],
        components: [
          { "/": "/s/????????????????", "#": "pair=?*" },
          { "/": "/connect/????????????????", "?": { pair: "?*" } },
        ],
      },
      {
        appIDs: ["98Y9HY82MU.ai.deus.machine"],
        components: [{ "/": "/connect/*", "?": { pair: "?*" } }],
      },
    ]);
    expect(readFileSync(new URL("_headers", publicDir), "utf8")).toContain(
      "/.well-known/apple-app-site-association\n  Content-Type: application/json"
    );
  });
});

describe("hasReturningUserMarker", () => {
  it("matches only an exact deus_user=1 cookie", () => {
    expect(hasReturningUserMarker(null)).toBe(false);
    expect(hasReturningUserMarker("")).toBe(false);
    expect(hasReturningUserMarker("deus_user=1")).toBe(true);
    expect(hasReturningUserMarker("x=1; deus_user=1")).toBe(true);
    expect(hasReturningUserMarker("deus_user=0")).toBe(false);
    expect(hasReturningUserMarker("xdeus_user=1")).toBe(false);
  });
});

describe("hasLoginCallbackParam", () => {
  it("matches only a non-empty deus_login_state query param", () => {
    expect(hasLoginCallbackParam("")).toBe(false);
    expect(hasLoginCallbackParam("?other=1")).toBe(false);
    expect(hasLoginCallbackParam("?deus_login_state=")).toBe(false);
    expect(hasLoginCallbackParam("?deus_login_state=abc-123")).toBe(true);
    expect(hasLoginCallbackParam("?a=1&deus_login_state=abc-123")).toBe(true);
  });
});
