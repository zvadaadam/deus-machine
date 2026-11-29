// Browsers without scroll timelines use the same mask. Resize covers new
// messages and composer height changes even while the reader is paused.
export function observeScrollFade(viewport: HTMLElement, transcript: HTMLElement) {
  if (
    typeof ResizeObserver === "undefined" ||
    (typeof CSS !== "undefined" &&
      typeof CSS.supports === "function" &&
      CSS.supports("(animation-timeline: scroll(self)) and (animation-range: 0px 44px)"))
  ) {
    return;
  }

  const updateEdges = () => {
    const { scrollTop, scrollHeight, clientHeight } = viewport;
    viewport.toggleAttribute("data-fade-start", scrollTop > 1);
    viewport.toggleAttribute("data-fade-end", scrollHeight - clientHeight - scrollTop > 1);
  };
  updateEdges();
  const observer = new ResizeObserver(updateEdges);
  observer.observe(viewport);
  observer.observe(transcript);
  viewport.addEventListener("scroll", updateEdges, { passive: true });
  return () => {
    observer.disconnect();
    viewport.removeEventListener("scroll", updateEdges);
    viewport.removeAttribute("data-fade-start");
    viewport.removeAttribute("data-fade-end");
  };
}
