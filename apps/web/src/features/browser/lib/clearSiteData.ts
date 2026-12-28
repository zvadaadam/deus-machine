import { native } from "@/platform";
import type { BrowserTabHandle } from "../types";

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
  currentUrl: string;
  handle: Pick<BrowserTabHandle, "reload">;
  clearOriginData?: typeof native.browserViews.clearOriginData;
}): Promise<ClearSiteDataOutcome> {
  const { currentUrl, handle, clearOriginData = native.browserViews.clearOriginData } = params;

  let parsed: URL;
  try {
    parsed = new URL(currentUrl);
  } catch {
    return { success: false, error: "Site data can only be cleared for http and https pages" };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { success: false, error: "Site data can only be cleared for http and https pages" };
  }

  try {
    const result = await clearOriginData(parsed.origin);
    if (!result.success) {
      return {
        success: false,
        hostname: parsed.hostname,
        error: result.error ?? "Unable to clear site data",
      };
    }

    handle.reload();
    return { success: true, hostname: parsed.hostname };
  } catch (err) {
    return {
      success: false,
      hostname: parsed.hostname,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
