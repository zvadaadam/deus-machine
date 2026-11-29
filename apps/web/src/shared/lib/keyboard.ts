export function isTextFieldFocused(): boolean {
  const el = document.activeElement;
  return (
    el instanceof HTMLElement &&
    (el.tagName === "INPUT" ||
      el.tagName === "TEXTAREA" ||
      el.isContentEditable ||
      el.getAttribute("role") === "textbox")
  );
}

/**
 * True when an IME composition owns the keystroke.
 * WebKit (Safari / iOS / iPadOS) dispatches the Enter key that commits a
 * composition with `isComposing === false` and `keyCode === 229`.
 */
export function isImeComposing(event: {
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
}): boolean {
  return Boolean(event.nativeEvent?.isComposing || event.nativeEvent?.keyCode === 229);
}
