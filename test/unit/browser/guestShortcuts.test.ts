import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { useBrowserNavigation } from "@/features/browser/hooks/useBrowserNavigation";
import type { BrowserTabState } from "@/features/browser/types";
import { webviewManager } from "@/features/browser/webview-manager";
import { stubWindow } from "./fakeWindow";

afterEach(() => vi.unstubAllGlobals());

it("takes the person's shortcuts from either kind of page before presence catches up", () => {
  stubWindow();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(Object.assign(new EventTarget(), { nodeType: 9 }) as never);
  const reload = vi.fn();
  const open = (id: string, ownerSessionId?: string) => {
    const page = webviewManager.getOrCreate(id, "", { isAgentPage: !!ownerSessionId });
    page.sync({ bounds: { x: 0, y: 0, width: 640, height: 400 }, isVisible: true });
    Object.assign(page.webview, { reload: () => reload(id) });
    const tabRef = { current: { currentUrl: "", ownerSessionId } as BrowserTabState };
    return function Page() {
      const getWebview = () => page.webview;
      useBrowserNavigation({ tabId: id, tabRef, getWebview, onUpdateTab: () => {} });
      return null;
    };
  };
  const pages = [open("own"), open("agents", "s1")];
  act(() => root.render(pages.map((Page, key) => createElement(Page, { key }))));
  for (const id of ["own", "agents"]) {
    const { webview } = webviewManager.get(id)!;
    webview.dispatchEvent(
      Object.assign(new Event("ipc-message"), {
        channel: "shortcut",
        args: ["reload"],
      })
    );
  }
  expect(reload.mock.calls).toEqual([["own"], ["agents"]]);
  act(() => root.unmount());
});
