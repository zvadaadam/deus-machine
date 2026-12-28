import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/platform/native/agent-browser", () => ({ setHeld: async () => {} }));

import {
  hidePointer,
  movePointer,
  POINTER_REST_MS,
  useAgentPointer,
} from "@/features/browser/agent/pointer";
import { followHolds } from "@/features/browser/agent/tabs";
import { browserRuntimeActions } from "@/features/browser/store/browserRuntimeStore";
import { webviewManager } from "@/features/browser/webview-manager";
import { createBrowserTabItem, type AgentTab } from "@/features/workspace-tabs/types";
import { workspaceLayoutActions } from "@/features/workspace/store/workspaceLayoutStore";
import { stubWindow } from "./fakeWindow";

const pane = { x: 100, y: 50, width: 640, height: 700 };
const pointer = () => useAgentPointer.getState().pointer;

describe("what moves the agent's pointer", () => {
  let tab: AgentTab;
  const at = (x: number, y: number, pressed = false) =>
    movePointer({ tabId: tab.id, x, y, pressed });

  beforeEach(() => {
    vi.useFakeTimers();
    stubWindow();
    webviewManager.disposeAll();
    browserRuntimeActions.resetAll();
    tab = createBrowserTabItem("w", "", { ownerSessionId: "s" }) as AgentTab;
    webviewManager
      .getOrCreate(tab.id, "", { isAgentPage: true })
      .sync({ bounds: pane, isVisible: true });
  });
  afterEach(() => {
    hidePointer(tab.id);
    webviewManager.disposeAll();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("is told only of a page on screen, so one behind costs no render", () => {
    const changed = vi.fn();
    const stop = useAgentPointer.subscribe(changed);
    webviewManager.get(tab.id)!.detach();
    at(10, 20, true);
    movePointer({ tabId: "gone", x: 1, y: 1, pressed: true });
    stop();
    expect(changed).not.toHaveBeenCalled();
  });

  it("keeps a press at its place while the pointer moves on, and tells two apart", () => {
    at(10, 20);
    expect(pointer()).toMatchObject({ x: 10, y: 20, press: null });
    at(10, 20, true);
    at(300, 400);
    expect(pointer()).toMatchObject({ x: 300, y: 400, press: { id: 1, x: 10, y: 20 } });
    at(10, 20, true);
    expect(pointer()?.press?.id).toBe(2);
  });

  it("rests after a pause, counted from the last move, and then does nothing more", () => {
    at(10, 20);
    vi.advanceTimersByTime(POINTER_REST_MS - 1);
    at(30, 20);
    vi.advanceTimersByTime(POINTER_REST_MS - 1);
    expect(pointer()?.resting).toBe(false);
    vi.advanceTimersByTime(1);
    expect(pointer()).toMatchObject({ x: 30, resting: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("goes when the page is held for the person, and is back when the agent moves again", () => {
    workspaceLayoutActions.addBackgroundBrowserTab("w", tab);
    const stop = followHolds();
    at(10, 20, true);
    browserRuntimeActions.updateTab(tab.id, { selectorActive: true });
    expect(pointer()).toBeNull();
    // A move main sent before it heard of the hold.
    at(30, 20);
    expect(pointer()).toBeNull();
    browserRuntimeActions.updateTab(tab.id, { selectorActive: false });
    stop();
    expect(pointer()).toBeNull();
    at(50, 20);
    expect(pointer()).toMatchObject({ x: 50, press: null });
  });
});
