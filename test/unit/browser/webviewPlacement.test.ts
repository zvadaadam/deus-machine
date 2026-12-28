import { beforeAll, describe, expect, it, vi } from "vitest";
import { webviewManager } from "@/features/browser/webview-manager";
import { placePage } from "@/features/browser/webview-placement";
import { stubWindow, type FakeElement } from "./fakeWindow";

const setPersonIn = vi.hoisted(() => vi.fn(async (_tabId: string, _isIn: boolean) => {}));
vi.mock("@/platform/native/agent-browser", () => ({ setPersonIn }));

// One for the file: the manager listens to the first window it meets.
const win = stubWindow();

const bounds = { x: 100, y: 50, width: 640, height: 800 };
const paneSize = { width: 640, height: 800 };

describe("where a page is drawn", () => {
  it("gives an agent's page in front the box a tab of the person's has", () => {
    const [agent, own] = [true, false].map((isAgentPage) =>
      placePage({ bounds, isAgentPage, paneSize, pointer: true })
    );
    expect(agent).toEqual(own);
    expect(own).toMatchObject({
      top: "50px",
      left: "100px",
      width: "640px",
      height: "800px",
      maskImage: "none",
      pointerEvents: "auto",
    });
  });

  it("masks an agent's page behind, at the pane's size, and never hides, fades or moves it out", () => {
    expect(placePage({ bounds: null, isAgentPage: true, paneSize, pointer: true })).toMatchObject({
      top: "0px",
      left: "0px",
      width: "640px",
      height: "800px",
      opacity: "1",
      visibility: "visible",
      maskImage: "linear-gradient(transparent, transparent)",
      pointerEvents: "none",
    });
  });

  it("moves the person's own tab out of the window when it is behind", () => {
    expect(placePage({ bounds: null, isAgentPage: false, paneSize, pointer: true })).toMatchObject({
      left: "-10000px",
      visibility: "hidden",
    });
  });

  it("takes no pointer while a panel edge is dragged", () => {
    const style = placePage({ bounds, isAgentPage: true, paneSize, pointer: false });
    expect(style.pointerEvents).toBe("none");
  });

  it("follows the pane while parked, and keeps the size it had when the pane closes", () => {
    const sizeOf = (id: string) => {
      const { width, height } = webviewManager.getOrCreate(id, "", { isAgentPage: true }).container
        .style;
      return `${width} ${height}`;
    };
    // An agent can open a tab before any pane was on screen.
    expect(sizeOf("early")).toBe("1280px 800px");
    webviewManager.setPaneSize({ width: 700, height: 900 });
    expect([sizeOf("early"), sizeOf("late")]).toEqual(["700px 900px", "700px 900px"]);
    webviewManager.setPaneSize({ width: -12, height: 900 });
    expect(sizeOf("early")).toBe("700px 900px");
    webviewManager.disposeAll();
  });
});

describe("the window's focus while an agent works", () => {
  let page: FakeElement;
  let field: FakeElement;
  const open = (id: string, isAgentPage = true) =>
    webviewManager.getOrCreate(id, "", { isAgentPage }).webview as unknown as FakeElement;
  const show = (id: string) =>
    webviewManager
      .get(id)!
      .sync({ bounds: { x: 0, y: 0, width: 640, height: 400 }, isVisible: true });
  const press = (key: string) =>
    win.page.dispatchEvent(Object.assign(new Event("keydown"), { key }));

  beforeAll(() => {
    field = win.createElement("input");
    page = open("agent-tab");
    show("agent-tab");
  });

  const settled = () => new Promise((done) => setTimeout(done, 20));

  it("goes back to the field the person types in, with the keys", async () => {
    field.focus();
    const heard = vi.fn();
    win.page.addEventListener("blur", (event) => event.target === win.page && heard(), true);
    win.clickIn(page);
    // At once for the document, so the field does not blink; the keys follow.
    expect(win.document.activeElement).toBe(field);
    await settled();
    expect(win.document.activeElement).toBe(field);
    expect(win.keysGoTo()).toBe(field);
    expect(field.focus).toHaveBeenLastCalledWith({ preventScroll: true });
    // An open select closes when it hears the window lose the focus.
    expect(heard).not.toHaveBeenCalled();
  });

  it("keeps a draft address's selection through both returns of focus", async () => {
    const url = win.createElement("input") as unknown as HTMLInputElement;
    win.page.addEventListener(
      "focus",
      (event) => {
        if (event.target === url) url.setSelectionRange(0, 20);
      },
      true
    );
    url.focus();
    url.setSelectionRange(4, 8, "backward");
    const selection = () => [url.selectionStart, url.selectionEnd, url.selectionDirection];
    win.clickIn(page);
    expect(selection()).toEqual([4, 8, "backward"]);
    await settled();
    expect(selection()).toEqual([4, 8, "backward"]);
    expect(win.keysGoTo()).toBe(url);
  });

  it("goes where the person went meanwhile, not back to where they were", async () => {
    const next = win.createElement("input");
    field.focus();
    win.clickIn(page);
    next.focus();
    await settled();
    expect(win.document.activeElement).toBe(next);
    win.clickIn(page);
    await settled();
    expect(win.keysGoTo()).toBe(next);
  });

  it("goes to nothing when the person had let go of it", async () => {
    field.focus();
    field.blur();
    await settled();
    win.clickIn(page);
    await settled();
    expect(win.document.activeElement).toBe(win.document.body);
    expect(win.keysGoTo()).toBe(win.document.body);
  });

  it("is the person's in a page they pressed, until they go elsewhere in the window", async () => {
    field.focus();
    setPersonIn.mockClear();
    // Main tells of the press before Chromium moves the focus.
    webviewManager.enter("agent-tab");
    win.clickIn(page);
    await settled();
    expect(win.keysGoTo()).toBe(page);
    expect(webviewManager.isPersonHere("agent-tab")).toBe(true);
    // The agent clicks there too, and in another of its pages, which gives the focus back.
    win.clickIn(page);
    win.clickIn(open("other-agent-tab"));
    await settled();
    expect(win.document.activeElement).toBe(page);
    // The whole app loses the focus, and the document's active element stays.
    win.page.dispatchEvent(Object.defineProperty(new Event("blur"), "target", { value: win.page }));
    expect(webviewManager.isPersonHere("agent-tab")).toBe(true);
    expect(setPersonIn.mock.calls).toEqual([["agent-tab", true]]);

    field.focus();
    expect(webviewManager.isPersonHere("agent-tab")).toBe(false);
    expect(setPersonIn).toHaveBeenLastCalledWith("agent-tab", false);
    win.clickIn(page);
    await settled();
    expect(win.keysGoTo()).toBe(field);
  });

  it("is given to a page again when it was taken back before main's word came", async () => {
    field.focus();
    win.clickIn(page);
    await settled();
    expect(win.document.activeElement).toBe(field);
    webviewManager.enter("agent-tab");
    await settled();
    expect(win.document.activeElement).toBe(page);
    expect(webviewManager.isPersonIn("agent-tab")).toBe(true);
  });

  it("goes into a page with the Tab key, and not with an agent's click after it", async () => {
    const next = win.createElement("input");
    field.focus();
    press("Tab");
    win.clickIn(page);
    await settled();
    expect(webviewManager.isPersonIn("agent-tab")).toBe(true);

    field.focus();
    press("Tab");
    next.focus();
    win.clickIn(page);
    await settled();
    expect(win.document.activeElement).toBe(next);
  });

  it.each([
    [true, true],
    [true, false],
    [false, false],
  ])(
    "keeps the keys after Tab and an agent click (cancelled %s, shown %s)",
    async (cancelled, shown) => {
      field.focus();
      setPersonIn.mockClear();
      if (cancelled)
        win.page.addEventListener("keydown", (e) => e.preventDefault(), { once: true });
      win.page.dispatchEvent(
        Object.assign(new Event("keydown", { cancelable: true }), { key: "Tab" })
      );
      win.clickIn(shown ? page : open("parked"));
      await settled();
      expect(win.keysGoTo()).toBe(field);
      expect(setPersonIn).not.toHaveBeenCalled();
    }
  );

  it("stays in a held page, where only the person's input arrives", async () => {
    const tab = webviewManager.get("agent-tab")!;
    field.focus();
    tab.held = true;
    expect(webviewManager.isPersonHere("agent-tab")).toBe(true);
    expect(webviewManager.isPersonIn("agent-tab")).toBe(false);
    win.clickIn(page);
    await settled();
    tab.held = false;
    expect(webviewManager.isPersonIn("agent-tab")).toBe(true);
  });

  it("can reach a page in front, and leaves it when another tab comes there", async () => {
    const tab = webviewManager.get("agent-tab")!;
    const access = () => [
      page.attributes.get("tabindex"),
      (tab.container as unknown as FakeElement).attributes.get("aria-hidden"),
    ];
    tab.detach();
    // Drawn out of sight: no key and no screen reader may reach it.
    expect(access()).toEqual(["-1", "true"]);
    show("agent-tab");
    expect(access()).toEqual([undefined, undefined]);
    webviewManager.enter("agent-tab");
    tab.detach();
    expect(win.keysGoTo()).toBe(win.document.body);
    expect(webviewManager.isPersonIn("agent-tab")).toBe(false);
    expect(access()).toEqual(["-1", "true"]);
  });

  it("goes back to a tab of the person's own, which is never kept from them", async () => {
    const own = open("own-tab", false);
    expect(own.attributes.has("tabindex")).toBe(false);
    win.clickIn(own);
    await settled();
    expect(win.keysGoTo()).toBe(own);
    win.clickIn(page);
    await settled();
    expect(win.document.activeElement).toBe(own);
    expect(win.keysGoTo()).toBe(own);
  });

  it("gives the page's id once it is ready, and none when the tab closed first", async () => {
    page.dispatchEvent(new Event("dom-ready"));
    const id = webviewManager.webContentsIdOf("agent-tab");
    expect(id).toEqual(expect.any(Number));
    expect(await webviewManager.get("agent-tab")!.ready).toBe(id);
    open("closed");
    const { ready } = webviewManager.get("closed")!;
    webviewManager.dispose("closed");
    expect(await ready).toBeNull();
  });
});
