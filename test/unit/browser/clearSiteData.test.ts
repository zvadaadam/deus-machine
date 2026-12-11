import { describe, expect, it, vi } from "vitest";
import { clearBrowserSiteData } from "@/features/browser/lib/clearSiteData";

describe("clearBrowserSiteData", () => {
  it("clears origin data via native IPC before reloading the active tab", async () => {
    const order: string[] = [];
    const reload = vi.fn(() => order.push("reload"));
    const addLog = vi.fn();
    const clearOriginData = vi.fn(async (origin: string) => {
      order.push(`clear:${origin}`);
      return { success: true, clearedCookies: 3 };
    });

    const outcome = await clearBrowserSiteData({
      tabId: "tab-1",
      currentUrl: "https://app.example.com:8443/settings?tab=auth",
      handle: { reload },
      addLog,
      clearOriginData,
    });

    expect(outcome).toEqual({ success: true, hostname: "app.example.com" });
    expect(order).toEqual(["clear:https://app.example.com:8443", "reload"]);
    expect(addLog).toHaveBeenCalledWith(
      "tab-1",
      "info",
      "Clearing site data for https://app.example.com:8443..."
    );
    expect(addLog).toHaveBeenCalledWith(
      "tab-1",
      "info",
      "Cleared site data for https://app.example.com:8443 and reloaded"
    );
  });

  it("reports failure truthfully without reloading on non-Electron web fallback or IPC error", async () => {
    const reload = vi.fn();
    const addLog = vi.fn();
    const clearOriginData = vi.fn(async () => ({
      success: false,
      error: "Clearing site data is only available in the desktop app",
    }));

    const outcome = await clearBrowserSiteData({
      tabId: "tab-1",
      currentUrl: "http://localhost:3000/dashboard",
      handle: { reload },
      addLog,
      clearOriginData,
    });

    expect(outcome).toEqual({
      success: false,
      hostname: "localhost",
      error: "Clearing site data is only available in the desktop app",
    });
    expect(reload).not.toHaveBeenCalled();
    expect(addLog).toHaveBeenCalledWith(
      "tab-1",
      "error",
      "Failed to clear site data: Clearing site data is only available in the desktop app"
    );
  });

  it("rejects non-http(s) URLs without calling IPC or reloading", async () => {
    const reload = vi.fn();
    const addLog = vi.fn();
    const clearOriginData = vi.fn();

    const outcome = await clearBrowserSiteData({
      tabId: "tab-1",
      currentUrl: "about:blank",
      handle: { reload },
      addLog,
      clearOriginData,
    });

    expect(outcome).toEqual({
      success: false,
      error: "Site data can only be cleared for http and https pages",
    });
    expect(clearOriginData).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });
});
