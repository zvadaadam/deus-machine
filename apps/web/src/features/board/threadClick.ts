const INTERACTIVE_SELECTOR =
  'a, button, input, textarea, select, summary, video, img, [role="button"], [role="link"], [role="menuitem"], [role="dialog"], [data-no-thread-open]';

export type RowClickTarget = {
  closest?: (selector: string) => unknown;
  parentElement?: { closest?: (selector: string) => unknown } | null;
};

export type RowClickEvent = {
  defaultPrevented: boolean;
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  target: EventTarget | RowClickTarget | null;
  currentTarget?: { contains?: (node: Node | null) => boolean } | null;
};

/** Whether a click on a channel message row should open its thread. */
export function shouldOpenThreadOnClick(
  event: RowClickEvent,
  selectedText = typeof window !== "undefined" ? (window.getSelection()?.toString() ?? "") : ""
): boolean {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    event.shiftKey
  ) {
    return false;
  }
  if (selectedText.length > 0) return false;
  const target = event.target as RowClickTarget | null;
  if (!target) return false;
  // Ignore React synthetic clicks bubbling from portals (popovers, dialogs, lightboxes).
  if (typeof event.currentTarget?.contains === "function") {
    try {
      if (!event.currentTarget.contains(target as unknown as Node)) return false;
    } catch {
      return false;
    }
  }
  const element = typeof target.closest === "function" ? target : target.parentElement;
  if (element?.closest?.(INTERACTIVE_SELECTOR)) return false;
  return true;
}
