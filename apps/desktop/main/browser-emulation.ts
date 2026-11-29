/**
 * Main-process helpers for the <webview>-based browser path.
 *
 *   1. CDP viewport emulation (requires debugger attach — cannot be done
 *      from executeJavaScript, which runs in the guest page context).
 *   2. DevTools open/close. To render DevTools inline inside the browser
 *      panel we use Electron's `setDevToolsWebContents`: the renderer hosts
 *      a second <webview> and passes its webContents id, then we attach the
 *      page's DevTools UI into it. Without that custom host, guest DevTools
 *      always open as a separate window — docked modes don't work because a
 *      <webview> guest doesn't own a BrowserWindow to dock into.
 *
 * Both identify the target by `webContentsId`, which the renderer gets from
 * `webview.getWebContentsId()` after the guest page attaches. Only a <webview>
 * guest hosted by the window that asks is accepted: the debugger and DevTools
 * never reach the app's own window or another window's guests.
 */

import { ipcMain, webContents, type IpcMainInvokeEvent, type WebContents } from "electron";
import { isLoopbackHttpUrl } from "../../../shared/browser";

/**
 * Guest webContents currently locked to loopback origins because their latest
 * navigation came from an unclicked `BrowserShow` auto-handoff. Maps
 * `webContentsId -> monotonic handoff generation` so delayed unlock events
 * from an earlier handoff cannot clear a newer handoff's lock.
 */
const loopbackLockedGuests = new Map<number, number>();

/** Attach redirect/navigation/input guards for one `<webview>` guest. */
export function attachAutoHandoffGuard(guestContents: WebContents): void {
  const id = guestContents.id;

  const liftLock = () => {
    const generation = loopbackLockedGuests.get(id);
    if (generation === undefined) return;
    loopbackLockedGuests.delete(id);
    const host = guestContents.hostWebContents;
    if (host && !host.isDestroyed()) {
      host.send("browser:loopback-lock-cleared", { webContentsId: id, generation });
    }
  };

  // Electron 45 dispatches guest mouse input on `before-mouse-event` and
  // keyboard input on `before-input-event`. Real click or Enter/Space
  // activation inside the page lifts the lock and notifies the renderer.
  guestContents.on("before-mouse-event", (_event, mouse) => {
    if (mouse.type === "mouseDown") liftLock();
  });

  guestContents.on("before-input-event", (_event, input) => {
    if (input.type === "keyDown" && (input.key === "Enter" || input.key === " ")) {
      liftLock();
    }
  });

  function guardNavigation(event: { url: string; preventDefault(): void }): void {
    if (
      loopbackLockedGuests.has(id) &&
      event.url !== "about:blank" &&
      !isLoopbackHttpUrl(event.url)
    ) {
      event.preventDefault();
    }
  }
  guestContents.on("will-frame-navigate", guardNavigation);
  guestContents.on("will-redirect", guardNavigation);

  guestContents.on("destroyed", () => {
    loopbackLockedGuests.delete(id);
  });
}

/**
 * Decide whether a `<webview>` guest popup (`window.open` / `target="_blank"`)
 * may be forwarded to the renderer as a new Browser tab. While loopback-locked,
 * ALL popups (even loopback ones) are denied so an unclicked handoff cannot
 * escape into a fresh unlocked tab.
 */
export function shouldAllowGuestWindowOpen(webContentsId: number, url: string): boolean {
  if (loopbackLockedGuests.has(webContentsId)) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function isGuestLoopbackLocked(webContentsId: number): boolean {
  return loopbackLockedGuests.has(webContentsId);
}

/** Update loopback lock state for a guest webContents (exported for tests). */
export function setGuestLoopbackLocked(
  webContentsId: number,
  locked: boolean,
  generation = 0
): void {
  if (locked) loopbackLockedGuests.set(webContentsId, generation);
  else loopbackLockedGuests.delete(webContentsId);
}

/** The <webview> guest `id` names, if the window asking hosts it; otherwise null. */
function ownGuest(event: IpcMainInvokeEvent, id: unknown): WebContents | null {
  if (typeof id !== "number") return null;
  const wc = webContents.fromId(id);
  if (!wc || wc.isDestroyed()) return null;
  if (wc.getType() !== "webview" || wc.hostWebContents?.id !== event.sender.id) return null;
  return wc;
}

export function registerBrowserEmulationHandlers(): void {
  ipcMain.handle(
    "browser_webview_emulation_set",
    async (
      event,
      {
        webContentsId,
        width,
        height,
        deviceScaleFactor,
        mobile,
        scale,
      }: {
        webContentsId: number;
        width: number;
        height: number;
        deviceScaleFactor: number;
        mobile: boolean;
        scale?: number;
      }
    ): Promise<{ success: boolean; error?: string }> => {
      const wc = ownGuest(event, webContentsId);
      if (!wc) return { success: false, error: "webContents not found" };

      // Track what we did so a partial failure (attach OK but setDeviceMetrics
      // throws, or zoom set but setTouchEmulation throws) doesn't leave the
      // guest zoomed / attached with stale overrides. The next emulation call
      // would then start from a corrupted state.
      const attachedHere = !wc.debugger.isAttached();
      let metricsApplied = false;
      let zoomChanged = false;
      try {
        if (attachedHere) wc.debugger.attach("1.3");

        // Always apply device-metrics override so the page reflows for the
        // emulated device (mobile UA + breakpoints kick in from the `mobile`
        // flag + width). Separately, a sub-unity `scale` shrinks the rendered
        // output so oversized viewports (Desktop 1920×1080 on a narrow panel)
        // still fit — that's exactly what webContents.setZoomFactor does.
        await wc.debugger.sendCommand("Emulation.setDeviceMetricsOverride", {
          width,
          height,
          deviceScaleFactor,
          mobile,
        });
        metricsApplied = true;
        wc.setZoomFactor(scale !== undefined && scale < 1 ? scale : 1);
        zoomChanged = true;

        await wc.debugger.sendCommand("Emulation.setTouchEmulationEnabled", {
          enabled: mobile,
          ...(mobile ? { maxTouchPoints: 5 } : {}),
        });

        return { success: true };
      } catch (err) {
        // Rollback: undo whatever partial work succeeded so the caller can
        // retry from a clean slate instead of layering state onto a half-done
        // emulation.
        try {
          if (metricsApplied && wc.debugger.isAttached()) {
            await wc.debugger.sendCommand("Emulation.clearDeviceMetricsOverride", {});
            await wc.debugger.sendCommand("Emulation.setTouchEmulationEnabled", {
              enabled: false,
            });
          }
          if (zoomChanged) wc.setZoomFactor(1);
          if (attachedHere && wc.debugger.isAttached()) wc.debugger.detach();
        } catch (rollbackErr) {
          console.error("[browser-emulation] rollback failed:", rollbackErr);
        }
        return { success: false, error: String(err) };
      }
    }
  );

  ipcMain.handle(
    "browser_webview_emulation_clear",
    async (
      event,
      { webContentsId }: { webContentsId: number }
    ): Promise<{ success: boolean; error?: string }> => {
      const wc = ownGuest(event, webContentsId);
      if (!wc) return { success: false, error: "webContents not found" };

      try {
        if (wc.debugger.isAttached()) {
          await wc.debugger.sendCommand("Emulation.clearDeviceMetricsOverride", {});
          await wc.debugger.sendCommand("Emulation.setTouchEmulationEnabled", { enabled: false });
          // Detach the debugger so Chromium fully releases emulation state and
          // re-runs layout against the webview element's real dimensions. Just
          // calling clearDeviceMetricsOverride leaves an active CDP session
          // that can retain stale viewport state — the page stays laid-out at
          // the previous mobile dims until something else (navigation, zoom
          // change) invalidates layout. Detaching is the cleanest signal.
          // Next setEmulation call re-attaches (it checks isAttached()).
          wc.debugger.detach();
        }
        wc.setZoomFactor(1);
        return { success: true };
      } catch (err) {
        return { success: false, error: String(err) };
      }
    }
  );

  ipcMain.handle(
    "browser_webview_devtools_open",
    (
      event,
      {
        webContentsId,
        devtoolsWebContentsId,
        mode = "detach",
      }: {
        webContentsId: number;
        /** Optional. When present, DevTools render into that webContents
         *  instead of Electron's default window — used by the renderer to
         *  dock DevTools inside the browser panel via a second <webview>. */
        devtoolsWebContentsId?: number;
        mode?: "right" | "bottom" | "undocked" | "detach";
      }
    ): { success: boolean; error?: string } => {
      const wc = ownGuest(event, webContentsId);
      if (!wc) return { success: false, error: "webContents not found" };
      try {
        if (devtoolsWebContentsId !== undefined) {
          const dt = ownGuest(event, devtoolsWebContentsId);
          if (!dt) {
            return { success: false, error: "devtools webContents not found" };
          }
          // setDevToolsWebContents only takes effect when DevTools aren't
          // already attached to a different host — close any prior session
          // so reopening into the panel works after a detached-open attempt.
          if (wc.isDevToolsOpened()) wc.closeDevTools();
          wc.setDevToolsWebContents(dt);
          wc.openDevTools();
          return { success: true };
        }
        wc.openDevTools({ mode });
        return { success: true };
      } catch (err) {
        return { success: false, error: String(err) };
      }
    }
  );

  ipcMain.handle(
    "browser_webview_devtools_close",
    (event, { webContentsId }: { webContentsId: number }): { success: boolean; error?: string } => {
      const wc = ownGuest(event, webContentsId);
      if (!wc) return { success: false, error: "webContents not found" };
      try {
        wc.closeDevTools();
        return { success: true };
      } catch (err) {
        return { success: false, error: String(err) };
      }
    }
  );

  ipcMain.handle(
    "browser_webview_loopback_lock",
    (
      event,
      {
        webContentsId,
        locked,
        generation,
      }: { webContentsId: number; locked: boolean; generation?: number }
    ): { success: boolean; error?: string } => {
      const wc = ownGuest(event, webContentsId);
      if (!wc) return { success: false, error: "webContents not found" };
      setGuestLoopbackLocked(
        wc.id,
        Boolean(locked),
        typeof generation === "number" ? generation : 0
      );
      return { success: true };
    }
  );
}
