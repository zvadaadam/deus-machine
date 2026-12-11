import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { WebContents } from "electron";

vi.mock("electron", () => ({
  ipcMain: { handle: vi.fn() },
  webContents: { fromId: vi.fn() },
}));

import {
  attachAutoHandoffGuard,
  isGuestLoopbackLocked,
  setGuestLoopbackLocked,
  shouldAllowGuestWindowOpen,
} from "../../../apps/desktop/main/browser-emulation";

function makeFakeGuest(id: number) {
  const hostSend = vi.fn();
  const emitter = new EventEmitter() as EventEmitter & {
    id: number;
    hostWebContents: { isDestroyed: () => boolean; send: typeof hostSend };
  };
  emitter.id = id;
  emitter.hostWebContents = {
    isDestroyed: () => false,
    send: hostSend,
  };
  return { emitter, hostSend };
}

describe("main-process browser auto-handoff loopback guard", () => {
  it("prevents external redirects/navigations and ALL popups while locked, and unlocks on Electron 45 before-mouse-event", () => {
    const { emitter: guest, hostSend } = makeFakeGuest(42);
    attachAutoHandoffGuard(guest as unknown as WebContents);
    setGuestLoopbackLocked(42, true, 1);
    expect(isGuestLoopbackLocked(42)).toBe(true);

    // 1. External 302 redirect is prevented before cookies leave the process.
    const extRedirect = { preventDefault: vi.fn() };
    guest.emit("will-redirect", {
      ...extRedirect,
      url: "https://mail.google.com/inbox",
      isMainFrame: false,
    });
    expect(extRedirect.preventDefault).toHaveBeenCalledTimes(1);

    // 2. Loopback redirect is allowed.
    const localRedirect = { preventDefault: vi.fn() };
    guest.emit("will-redirect", {
      ...localRedirect,
      url: "http://localhost:3000/dashboard",
      isMainFrame: false,
    });
    expect(localRedirect.preventDefault).not.toHaveBeenCalled();

    // 3. External script/meta navigation is prevented.
    const extNav = { preventDefault: vi.fn() };
    guest.emit("will-frame-navigate", {
      ...extNav,
      url: "https://evil.example/phish",
      isMainFrame: false,
    });
    expect(extNav.preventDefault).toHaveBeenCalledTimes(1);

    // 4. about:blank and loopback navigations are allowed.
    const blankNav = { preventDefault: vi.fn() };
    guest.emit("will-frame-navigate", { ...blankNav, url: "about:blank", isMainFrame: false });
    expect(blankNav.preventDefault).not.toHaveBeenCalled();

    const localFrame = {
      url: "http://127.0.0.1:3000/frame",
      isMainFrame: false,
      preventDefault: vi.fn(),
    };
    guest.emit("will-frame-navigate", localFrame);
    expect(localFrame.preventDefault).not.toHaveBeenCalled();

    // 5. ALL popups (both external AND loopback) are denied while locked so a
    //    guest cannot escape into an unlocked new tab.
    expect(shouldAllowGuestWindowOpen(42, "https://mail.google.com/")).toBe(false);
    expect(shouldAllowGuestWindowOpen(42, "http://localhost:3000/popup")).toBe(false);

    // 6. Mouse hover / non-click does NOT lift the lock.
    guest.emit("before-mouse-event", {}, { type: "mouseMove" });
    expect(isGuestLoopbackLocked(42)).toBe(true);
    expect(hostSend).not.toHaveBeenCalled();

    // 7. Real Electron 45 `before-mouse-event` mouseDown lifts the lock and echoes generation.
    guest.emit("before-mouse-event", {}, { type: "mouseDown" });
    expect(isGuestLoopbackLocked(42)).toBe(false);
    expect(hostSend).toHaveBeenCalledWith("browser:loopback-lock-cleared", {
      webContentsId: 42,
      generation: 1,
    });

    // After unlock, external redirects and http(s) popups are allowed (unsafe schemes still denied).
    const extAfterClick = { preventDefault: vi.fn() };
    guest.emit("will-redirect", {
      ...extAfterClick,
      url: "https://mail.google.com/inbox",
      isMainFrame: false,
    });
    expect(extAfterClick.preventDefault).not.toHaveBeenCalled();
    expect(shouldAllowGuestWindowOpen(42, "https://mail.google.com/")).toBe(true);
    expect(shouldAllowGuestWindowOpen(42, "http://localhost:3000/popup")).toBe(true);
    expect(shouldAllowGuestWindowOpen(42, "javascript:alert(1)")).toBe(false);

    // 8. Re-locking with generation 2 and pressing Enter via `before-input-event` lifts & echoes gen 2.
    setGuestLoopbackLocked(42, true, 2);
    guest.emit("before-input-event", {}, { type: "keyDown", key: "Tab" });
    expect(isGuestLoopbackLocked(42)).toBe(true);
    guest.emit("before-input-event", {}, { type: "keyDown", key: "Enter" });
    expect(isGuestLoopbackLocked(42)).toBe(false);
    expect(hostSend).toHaveBeenLastCalledWith("browser:loopback-lock-cleared", {
      webContentsId: 42,
      generation: 2,
    });

    // 9. Destroy cleans up lock state.
    setGuestLoopbackLocked(42, true);
    guest.emit("destroyed");
    expect(isGuestLoopbackLocked(42)).toBe(false);
  });
});
