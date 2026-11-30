import { native } from "@/platform";
import type { BrowserTabHandle, ConsoleLog } from "../types";

interface ClearSiteDataOutcome {
  success: boolean;
  hostname?: string;
  error?: string;
}

/**
 * Clear origin-scoped cookies and site storage for an active browser tab and
 * reload the tab only when the clear succeeds.
 */
export async function clearBrowserSiteData(params: {
  tabId: string;
  currentUrl: string;
  handle: Pick<BrowserTabHandle, "reload">;
  addLog: (tabId: string, level: ConsoleLog["level"], message: string) => void;
  clearOriginData?: typeof native.browserViews.clearOriginData;
}): Promise<ClearSiteDataOutcome> {
  const {
    tabId,
    currentUrl,
    handle,
    addLog,
    clearOriginData = native.browserViews.clearOriginData,
  } = params;

  let parsed: URL;
  try {
    parsed = new URL(currentUrl);
  } catch {
    const error = "Site data can only be cleared for http and https pages";
    addLog(tabId, "error", error);
    return { success: false, error };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    const error = "Site data can only be cleared for http and https pages";
    addLog(tabId, "error", error);
    return { success: false, error };
  }

  addLog(tabId, "info", `Clearing site data for ${parsed.origin}...`);
  try {
    const result = await clearOriginData(parsed.origin);
    if (!result.success) {
      const error = result.error ?? "Unable to clear site data";
      addLog(tabId, "error", `Failed to clear site data: ${error}`);
      return { success: false, hostname: parsed.hostname, error };
    }

    handle.reload();
    addLog(tabId, "info", `Cleared site data for ${parsed.origin} and reloaded`);
    return { success: true, hostname: parsed.hostname };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    addLog(tabId, "error", `Failed to clear site data: ${error}`);
    return { success: false, hostname: parsed.hostname, error };
  }
}
