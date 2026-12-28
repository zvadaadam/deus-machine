// Keeps the keyboard with the person while an agent works: an agent's page that takes the
// window's focus gives it back at once, unless it was the person who went into it.

/** What the keeper asks about the window's pages. */
export interface AgentPages {
  isAgentPage(element: Element | null): boolean;
  /** The agent's input is refused there, so any focus that arrives is the person's. */
  isHeld(element: Element | null): boolean;
  /** The person went into an agent's page, or left it for something else in the window. */
  onPersonIn(page: HTMLElement, isIn: boolean): void;
}

export interface FocusKeeper {
  isPersonIn(page: Element): boolean;
  /** The person pressed the page: the focus is theirs, also when it was just taken back. */
  enter(page: HTMLElement): void;
}

/** Focus that follows the Tab key this closely was moved by it. */
const TAB_MS = 100;

function giveBackFocus(element: HTMLElement | null): void {
  if (!element?.isConnected) return;
  // The address bar selects its whole value on focus.
  const field =
    element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement ? element : null;
  const start = field?.selectionStart;
  const end = field?.selectionEnd;
  const direction = field?.selectionDirection;
  element.focus({ preventScroll: true });
  if (start != null && end != null) field?.setSelectionRange(start, end, direction ?? undefined);
}

/**
 * An agent's click gives its page the window's focus, and the person's next
 * keys would go there. No `focusin` tells of it, since the page is a frame:
 *
 * - From a field to a page, the window hears its own `blur`, with the
 *   `<webview>` already the active element.
 * - From one page to another it hears only the `focus` that Electron sends the
 *   new `<webview>` a moment later, which does not bubble.
 *
 * Chromium is in the middle of moving the focus then. A `focus()` inside the
 * event moves what the document says and not where the keys go. So a field
 * gets it twice: at once, or its caret and ring would blink on every click of
 * the agent, and again in the next task, which brings the keys.
 *
 * When the whole app loses the focus the document's active element stays, so
 * the person is still where they were.
 */
export function keepFocusWithThePerson(pages: AgentPages): FocusKeeper {
  const active = () => document.activeElement as HTMLElement | null;
  /** What has the focus by the person's own doing. */
  let person: HTMLElement | null = active();
  /** An agent's page that has the keys, until the next task takes them back. */
  let taker: HTMLElement | null = null;
  let tab: KeyboardEvent | null = null;

  function moveTo(element: HTMLElement | null): void {
    const before = person;
    if (element === before) return;
    person = element;
    if (before && pages.isAgentPage(before)) pages.onPersonIn(before, false);
    if (element && pages.isAgentPage(element)) pages.onPersonIn(element, true);
  }

  const isIntruder = (page: HTMLElement | null) =>
    page !== person && pages.isAgentPage(page) && !pages.isHeld(page);

  // A message and not a timer, which would wait longer.
  const nextTask = new MessageChannel();
  nextTask.port1.onmessage = () => {
    // The person may have moved on meanwhile, or gone into the page.
    if (isIntruder(taker) && (active() === taker || active() === person)) {
      // What the document already calls active takes no `focus()`, so it lets go first.
      active()?.blur();
      giveBackFocus(person);
    } else if (!isIntruder(active())) {
      moveTo(active());
    }
    taker = null;
  };

  const settle = (event: Event) => {
    // A field's own blur comes before it is known where the focus goes.
    if (event.type === "blur" && event.target !== window) return;
    const page = active();
    // A Tab a menu consumed moved nothing, and a parked page is out of the Tab order.
    const byTab =
      tab &&
      !tab.defaultPrevented &&
      performance.now() - tab.timeStamp < TAB_MS &&
      page?.getAttribute("tabindex") !== "-1";
    // The body is where the focus passes on its way.
    if (page !== document.body) tab = null;
    if (byTab || !isIntruder(page)) {
      if (!taker) moveTo(page);
      return;
    }
    // Nothing else hears of it: an open select closes when the window's focus goes.
    event.stopImmediatePropagation();
    taker = page;
    if (event.type === "blur") giveBackFocus(person);
    nextTask.port2.postMessage(null);
  };

  window.addEventListener("focus", settle, true);
  window.addEventListener("blur", settle, true);
  window.addEventListener(
    "keydown",
    (event) => {
      tab = event.key === "Tab" ? event : null;
    },
    true
  );
  // Focus the person let go of (a click on nothing) is not given back later.
  window.addEventListener("focusout", () =>
    setTimeout(() => {
      if (!taker && active() === document.body) moveTo(null);
    })
  );

  return {
    isPersonIn: (page) => page === person && pages.isAgentPage(page),
    enter(page) {
      moveTo(page);
      if (active() !== page) page.focus({ preventScroll: true });
    },
  };
}
