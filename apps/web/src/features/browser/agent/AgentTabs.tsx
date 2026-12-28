// Connects the window to the agents' tabs: main's events and the open workspaces. Draws nothing;
// mounted once, where the native Browser exists.

import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import {
  AGENT_BROWSER_CLOSE_TAB,
  AGENT_BROWSER_LINK_CLOSED,
  AGENT_BROWSER_OPEN_TAB,
  AGENT_BROWSER_POINTER,
  AGENT_BROWSER_TAB_USED,
} from "@shared/events";
import { useHostWorkspaces } from "@/features/workspace/api";
import { native } from "@/platform";
import { webviewManager } from "../webview-manager";
import { movePointer } from "./pointer";
import {
  closeTab,
  followHolds,
  keepTabsIn,
  linkClosed,
  openTab,
  tabUsed,
  type AgentTabHome,
} from "./tabs";

/** Where agents' tabs may open; undefined until the workspaces are read. */
function useAgentTabHome(): AgentTabHome | undefined {
  const { data: groups } = useHostWorkspaces();
  return useMemo(
    () =>
      groups &&
      new Map(groups.flatMap(({ workspaces }) => workspaces.map((each) => [each.id, each]))),
    [groups]
  );
}

export function AgentTabs() {
  const home = useAgentTabHome();
  const homeRef = useRef<AgentTabHome>(new Map());
  useLayoutEffect(() => {
    if (home) homeRef.current = home;
  }, [home]);

  useEffect(() => {
    const stops = [
      native.events.on(AGENT_BROWSER_OPEN_TAB, (event) => void openTab(event, homeRef.current)),
      native.events.on(AGENT_BROWSER_CLOSE_TAB, closeTab),
      native.events.on(AGENT_BROWSER_LINK_CLOSED, linkClosed),
      native.events.on(AGENT_BROWSER_TAB_USED, tabUsed),
      native.events.on(AGENT_BROWSER_POINTER, movePointer),
      native.agentBrowser.onPersonIn(({ tabId }) => webviewManager.enter(tabId)),
      followHolds(),
    ];
    return () => stops.forEach((stop) => stop());
  }, []);

  const canOpenTabs = home !== undefined;
  useEffect(() => {
    if (canOpenTabs) void native.agentBrowser.ready();
  }, [canOpenTabs]);
  useEffect(() => {
    if (home) keepTabsIn(home);
  }, [home]);

  return null;
}
