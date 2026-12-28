// The Browser tabs agents drive: opening and closing them as Electron main asks, and which are
// held for the person. A tab names its chat (`ownerSessionId`); nothing here outlives the window.

import { AGENT_TAB_OPEN_TIMEOUT_MS, agentTabSrc } from "@shared/browser";
import type { AppEventMap } from "@shared/events";
import {
  useWorkspaceLayoutStore,
  useWorkspaceStore,
  workspaceLayoutActions,
} from "@/features/workspace/store";
import { createBrowserTabItem, isAgentTab, type AgentTab } from "@/features/workspace-tabs/types";
import { native } from "@/platform";
import { useBrowserRuntimeStore } from "../store/browserRuntimeStore";
import { webviewManager } from "../webview-manager";
import { hidePointer } from "./pointer";

type EventOf<K extends keyof AppEventMap> = AppEventMap[K];

/** Where agents' tabs may open: the open workspaces by id. */
export type AgentTabHome = ReadonlyMap<string, { kind: string }>;

/** Counts the agents' uses of their tabs: of two pages at one address, the one used last is shown. */
let lastUse = 0;

/** Every agent's tab in this window, in any workspace. */
function agentTabs(): { workspaceId: string; tab: AgentTab }[] {
  return Object.entries(useWorkspaceLayoutStore.getState().layouts).flatMap(
    ([workspaceId, { workspaceTabs }]) =>
      workspaceTabs.filter(isAgentTab).map((tab) => ({ workspaceId, tab }))
  );
}

/**
 * Bring forward the tab a chat's agent already has at this address, in a panel
 * that can be seen; of two, the one the agent used last. False when it has none
 * there, and nothing changed.
 */
export function showOwnTab(workspaceId: string, sessionId: string, url: string): boolean {
  const address = URL.parse(url)?.href;
  if (!address) return false;
  const { workspaceTabs, panelMode } = workspaceLayoutActions.getLayout(workspaceId);
  let tab: AgentTab | undefined;
  let latest = 0;
  for (const candidate of workspaceTabs) {
    if (!isAgentTab(candidate) || candidate.ownerSessionId !== sessionId) continue;
    const page = webviewManager.get(candidate.id);
    if (!page || page.lastUsed < latest || URL.parse(page.address())?.href !== address) continue;
    latest = page.lastUsed;
    tab = candidate;
  }
  if (!tab) return false;
  // The person in the page of another tab would lose it, and their next keys. It is marked
  // unseen instead.
  const focused = webviewManager.focusedId();
  if (focused !== tab.id && workspaceTabs.some(({ id }) => id === focused)) {
    workspaceLayoutActions.updateWorkspaceTab(workspaceId, tab.id, "browser", (each) => ({
      ...each,
      unseen: true,
    }));
    return true;
  }
  workspaceLayoutActions.selectWorkspaceTab(workspaceId, tab.id);
  if (panelMode === "chat") workspaceLayoutActions.setPanelMode(workspaceId, "split");
  return true;
}

/**
 * A tab is held for the person while their inspector is on in it, which would
 * read a click of the agent's as theirs. Tells the page and main of each change,
 * and main refuses the agent's input meanwhile.
 */
export function followHolds(): () => void {
  return useBrowserRuntimeStore.subscribe(({ byTabId }, before) => {
    for (const [tabId, { selectorActive: held }] of Object.entries(byTabId)) {
      if (held === !!before.byTabId[tabId]?.selectorActive) continue;
      const page = webviewManager.get(tabId);
      if (!page?.isAgentPage) continue;
      page.held = held;
      if (held) hidePointer(tabId);
      void native.agentBrowser.setHeld(tabId, held);
    }
  });
}

function refusal(home: AgentTabHome, workspaceId: string): string | null {
  const workspace = home.get(workspaceId);
  if (!workspace) return "This chat's workspace is not open in Deus.";
  return workspace.kind === "cloud" ? "A cloud workspace has no tabs in this window." : null;
}

function inFront(workspaceId: string, tabId: string): boolean {
  if (useWorkspaceStore.getState().selectedWorkspaceId !== workspaceId) return false;
  const { activeWorkspaceTabId, panelMode } = workspaceLayoutActions.getLayout(workspaceId);
  return activeWorkspaceTabId === tabId && panelMode !== "chat";
}

/**
 * Open a blank tab for a chat behind the one in front, and offer its page to
 * the agent. One opened by a page the person is in comes to the front: they
 * clicked something for it.
 */
export async function openTab(
  { requestId, workspaceId, sessionId, openerTabId }: EventOf<"agent-browser:open-tab">,
  home: AgentTabHome
): Promise<void> {
  const refused = refusal(home, workspaceId);
  if (refused) return native.agentBrowser.tabFailed(requestId, refused);

  const forPerson = openerTabId && webviewManager.isPersonHere(openerTabId);
  const tab: AgentTab = {
    ...createBrowserTabItem(workspaceId, "", { unseen: true }),
    ownerSessionId: sessionId,
  };
  // The page is made now, not when the person first looks: the agent needs it at once.
  const page = webviewManager.getOrCreate(tab.id, agentTabSrc(requestId), {
    isAgentPage: true,
  });
  workspaceLayoutActions.addBackgroundBrowserTab(workspaceId, tab);
  if (forPerson) workspaceLayoutActions.selectWorkspaceTab(workspaceId, tab.id);

  const close = () =>
    workspaceLayoutActions.closeWorkspaceTab(workspaceId, tab.id, { nextActiveTabId: openerTabId });
  // Main gives the request up after the same time. Closing the tab ends the wait here.
  const tooLate = setTimeout(close, AGENT_TAB_OPEN_TIMEOUT_MS);
  const webContentsId = await page.ready;
  clearTimeout(tooLate);
  if (webContentsId === null) {
    return native.agentBrowser.tabFailed(requestId, "The tab was closed before it was ready.");
  }
  const ready = await native.agentBrowser.tabReady({
    requestId,
    workspaceId,
    sessionId,
    tabId: tab.id,
    webContentsId,
  });
  if (!ready.ok) return close();
  // Main missed changes while the page opened. Entering a popup reports presence itself.
  const personIn = webviewManager.isPersonIn(tab.id);
  // The person may be typing somewhere else by now, and the keys stay there.
  const free =
    document.activeElement === document.body || webviewManager.focusedId() === openerTabId;
  const enter = forPerson && !personIn && free && inFront(workspaceId, tab.id);
  await Promise.all([
    enter ? webviewManager.enter(tab.id) : native.agentBrowser.setPersonIn(tab.id, personIn),
    native.agentBrowser.setHeld(tab.id, page.held),
  ]);
}

export function closeTab({ tabId }: EventOf<"agent-browser:close-tab">): void {
  closeTabs((entry) => entry.tab.id === tabId);
}

/**
 * The chat's agent has gone: its tabs go too, but for one the person looks at or is in. A tab in
 * front counts before its page shows: a popup the person asked for is theirs from the start.
 */
export function linkClosed({ sessionId }: EventOf<"agent-browser:link-closed">): void {
  closeTabs(
    ({ workspaceId, tab }) =>
      tab.ownerSessionId === sessionId &&
      !webviewManager.isPersonHere(tab.id) &&
      !webviewManager.get(tab.id)?.isOnScreen() &&
      !inFront(workspaceId, tab.id)
  );
}

/** Close the tabs of a workspace that is no longer open. */
export function keepTabsIn(home: AgentTabHome): void {
  closeTabs(({ workspaceId }) => refusal(home, workspaceId) !== null);
}

function closeTabs(which: (entry: { workspaceId: string; tab: AgentTab }) => boolean): void {
  for (const { workspaceId, tab } of agentTabs().filter(which)) {
    workspaceLayoutActions.closeWorkspaceTab(workspaceId, tab.id);
  }
}

export function tabUsed({ tabId }: EventOf<"agent-browser:tab-used">): void {
  const page = webviewManager.get(tabId);
  if (page) page.lastUsed = ++lastUse;
}
