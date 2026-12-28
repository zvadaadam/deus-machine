import { afterEach, describe, expect, it, vi } from "vitest";

const platform = vi.hoisted(() => ({ nativeBrowser: false }));
vi.mock("@/platform/capabilities", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/capabilities")>();
  return {
    ...actual,
    capabilities: new Proxy(actual.capabilities, {
      get: (target, key) =>
        key === "nativeBrowser" ? platform.nativeBrowser : Reflect.get(target, key),
    }),
  };
});

import {
  anyContentTabVisible,
  getVisibleTools,
  isTabVisible,
  tabsFor,
} from "@/features/workspace-tabs/registry";
import * as config from "@/shared/config/backend.config";

describe("workspace tools", () => {
  afterEach(() => {
    platform.nativeBrowser = false;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  it.each(["electron", "web-dev", "web-standalone", "web-production", "web-direct"] as const)(
    "gates Device and its New Tab tile on the same support in %s",
    (mode) => {
      vi.spyOn(config, "getDeploymentMode").mockReturnValue(mode);
      vi.stubEnv("VITE_CLOUD_DIRECT", mode === "web-direct" ? "1" : "0");
      for (const available of [true, false]) {
        const local = tabsFor({ kind: "worktree" }, { deviceAvailable: available });
        const cloud = tabsFor({ kind: "cloud" }, { deviceAvailable: available });
        const visible = (mode === "electron" || mode === "web-dev") && available;
        expect(isTabVisible("device", local)).toBe(visible);
        expect(getVisibleTools(local).some((tool) => tool.id === "device")).toBe(visible);
        expect(isTabVisible("device", cloud)).toBe(mode !== "web-direct");
        expect(anyContentTabVisible(cloud)).toBe(mode !== "web-direct");
      }
    }
  );
  it("shows Browser by default when nativeBrowser is available and keeps cloud Browser independent", () => {
    platform.nativeBrowser = true;
    expect(isTabVisible("browser")).toBe(true);
    expect(getVisibleTools().some((tool) => tool.id === "browser")).toBe(true);

    platform.nativeBrowser = false;
    expect(isTabVisible("browser")).toBe(false);
    expect(isTabVisible("browser", tabsFor({ kind: "cloud" }))).toBe(true);
  });
  it("gates Browser (remote local preview) in relay web-production mode behind Experimental remote_preview", () => {
    platform.nativeBrowser = false;
    vi.spyOn(config, "getDeploymentMode").mockReturnValue("web-production");

    // Default off until Settings → Experimental → Remote localhost preview is enabled.
    const defaultOff = tabsFor({ kind: "worktree" });
    expect(isTabVisible("browser", defaultOff)).toBe(false);
    expect(getVisibleTools(defaultOff).some((tool) => tool.id === "browser")).toBe(false);

    // Enabled when the experimental toggle is on in web-production mode.
    const enabled = tabsFor({ kind: "worktree" }, { remotePreviewEnabled: true });
    expect(isTabVisible("browser", enabled)).toBe(true);
    expect(getVisibleTools(enabled).some((tool) => tool.id === "browser")).toBe(true);

    // Still hidden outside web-production without nativeBrowser.
    vi.spyOn(config, "getDeploymentMode").mockReturnValue("web-dev");
    expect(isTabVisible("browser", enabled)).toBe(false);
  });
  it("keeps hosted web chat-only even when a workspace has devices", () => {
    platform.nativeBrowser = true;
    vi.stubEnv("VITE_CLOUD_DIRECT", "1");
    for (const kind of ["cloud", "worktree"]) {
      expect(getVisibleTools(tabsFor({ kind }, { deviceAvailable: true }))).toEqual([]);
    }
  });
});
