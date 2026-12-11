// Composes the per-chat browser automation tools powered by agent-browser.
// Each chat drives its own private headless browser session; BrowserShow hands
// a page off to the person's Browser tab in Deus.

import type { DeusTool } from "@shared/host-tool";
import { browserFor, existingBrowserFor } from "../agent-browser-client";
import { createInspectionTools } from "./inspection-tools";
import { createInteractionTools } from "./interaction-tools";
import { createNavigationTools } from "./navigation-tools";

export {
  ALLOWED_BATCH_COMMANDS,
  normalizeShowUrl,
  rejectLeadingDash,
  SUPPORTED_BROWSER_DEVICES,
  validateBatchActions,
} from "./validation";

export function createBrowserTools(sessionId: string): DeusTool<[signal?: AbortSignal]>[] {
  // Allocate lazily on first actual browser tool invocation so chats that never
  // use the browser don't accumulate entries in the process-wide session map.
  const getBrowser = () => browserFor(sessionId);
  const getExistingBrowser = () => existingBrowserFor(sessionId);
  return [
    ...createNavigationTools(getBrowser, getExistingBrowser),
    ...createInteractionTools(getBrowser),
    ...createInspectionTools(sessionId, getBrowser),
  ];
}
