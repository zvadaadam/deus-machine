// Where a tab's page sits in the window and how it is drawn: the one place that decides it.
// Pure, so the rules an agent's page depends on can be read and tested without a window.

export type Size = { width: number; height: number };
export type Bounds = Size & { x: number; y: number };

/** z-index reserved for <webview> guests and the overlays that must render
 *  on top of them (focus-mode composer, inspect overlays). */
export const WEBVIEW_BASE_Z = 0;
export const WEBVIEW_OVERLAY_Z = 20;

/** A parked page's size until a Browser pane has been measured. */
export const UNMEASURED_PANE: Size = { width: 1280, height: 800 };

export interface PagePlace {
  /** The page's box while the tab is on screen; null while it is not. */
  bounds: Bounds | null;
  /** The page is an agent's tab, not one of the person's own. */
  isAgentPage: boolean;
  /** The Browser pane's size as last measured. */
  paneSize: Size;
  /** False while a panel edge is dragged: a page would swallow the pointer. */
  pointer: boolean;
}

const HIDDEN = {
  position: "fixed",
  top: "0",
  left: "-10000px",
  width: "1px",
  height: "1px",
  opacity: "0",
  visibility: "hidden",
  pointerEvents: "none",
  zIndex: String(WEBVIEW_BASE_Z),
};

/**
 * The style of a tab's container. On screen every tab has its box. Off screen
 * the person's own is hidden, and an agent's is drawn all the same: hidden,
 * moved aside or at opacity 0 a page draws one frame a second or misses the
 * agent's clicks (measured, Electron 45.3.3). So it stays in the window behind
 * a transparent mask, where it shows nothing and takes no pointer, at the
 * pane's size, so coming to the front changes nothing for it.
 */
export function placePage({
  bounds,
  isAgentPage,
  paneSize,
  pointer,
}: PagePlace): Record<string, string> {
  if (!bounds && !isAgentPage) return HIDDEN;
  const { x, y, width, height } = bounds ?? { x: 0, y: 0, ...paneSize };
  return {
    position: "fixed",
    top: `${y}px`,
    left: `${x}px`,
    width: `${width}px`,
    height: `${height}px`,
    opacity: "1",
    visibility: "visible",
    maskImage: bounds ? "none" : "linear-gradient(transparent, transparent)",
    pointerEvents: bounds && pointer ? "auto" : "none",
    zIndex: String(WEBVIEW_BASE_Z),
  };
}
