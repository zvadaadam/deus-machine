// The window hosts a local chat's browser tabs. The inspector can hold a tab
// for the person, and focus can move independently of the inspector.

import { AGENT_BROWSER_PERSON_IN, type AppEventMap } from "@shared/events";
import { getErrorMessage } from "@shared/lib/errors";
import { invoke } from "../electron/invoke";
import { on } from "./events";

export interface AgentBrowserTabReady {
  /** The `agent-browser:open-tab` this answers. */
  requestId: string;
  workspaceId: string;
  sessionId: string;
  tabId: string;
  webContentsId: number;
}

export function ready(): Promise<void> {
  return invoke("agent_browser_ready");
}

/** Offer a tab to its chat's agent. A refusal says why, in words the agent reads too. */
export async function tabReady(
  tab: AgentBrowserTabReady
): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    return await invoke("agent_browser_tab_ready", { ...tab });
  } catch (error) {
    return { ok: false, reason: getErrorMessage(error) };
  }
}

/** A fact told to main, which no caller here can act on: `invoke` has reported a failure. */
const reported = () => {};

export function tabFailed(requestId: string, reason: string): Promise<void> {
  return invoke<void>("agent_browser_tab_failed", { requestId, reason }).catch(reported);
}

export function setHeld(tabId: string, held: boolean): Promise<void> {
  return invoke<void>("agent_browser_set_held", { tabId, held }).catch(reported);
}

export function setPersonIn(tabId: string, personIn: boolean): Promise<void> {
  return invoke<void>("agent_browser_set_person_in", { tabId, in: personIn }).catch(reported);
}

export function onPersonIn(listener: (event: AppEventMap[typeof AGENT_BROWSER_PERSON_IN]) => void) {
  return on(AGENT_BROWSER_PERSON_IN, listener);
}
