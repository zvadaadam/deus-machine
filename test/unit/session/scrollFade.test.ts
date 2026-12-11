import { afterEach, expect, it, vi } from "vitest";
import { observeScrollFade } from "@/features/session/lib/scrollFade";

afterEach(() => vi.unstubAllGlobals());

it.each([undefined, {}, { supports: () => false }])(
  "tracks overflow on scroll and resize without native timeline support (%j)",
  (css) => {
    vi.stubGlobal("CSS", css);
    const observe = vi.fn();
    const disconnect = vi.fn();
    let resize!: () => void;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe = observe;
        disconnect = disconnect;
        constructor(callback: () => void) {
          resize = callback;
        }
      }
    );
    const edges = new Set<string>();
    const viewport = Object.assign(new EventTarget(), {
      scrollTop: 0,
      clientHeight: 100,
      scrollHeight: 300,
      toggleAttribute: (name: string, on: boolean) => (on ? edges.add(name) : edges.delete(name)),
      removeAttribute: (name: string) => edges.delete(name),
    });
    const transcript = {} as HTMLElement;
    const cleanup = observeScrollFade(viewport as unknown as HTMLElement, transcript);
    expect(observe.mock.calls).toEqual([[viewport], [transcript]]);
    expect([...edges]).toEqual(["data-fade-end"]);

    viewport.scrollTop = 50;
    viewport.dispatchEvent(new Event("scroll"));
    expect(edges).toEqual(new Set(["data-fade-start", "data-fade-end"]));
    viewport.scrollTop = 200;
    viewport.dispatchEvent(new Event("scroll"));
    expect([...edges]).toEqual(["data-fade-start"]);

    viewport.scrollHeight += 100;
    resize();
    expect(edges.has("data-fade-end")).toBe(true);
    cleanup!();
    expect(disconnect).toHaveBeenCalledOnce();
    viewport.dispatchEvent(new Event("scroll"));
    expect(edges.size).toBe(0);
  }
);

it("leaves the mask to CSS when timelines work or resize observation is unavailable", () => {
  const viewport = {} as HTMLElement;
  vi.stubGlobal("ResizeObserver", vi.fn());
  vi.stubGlobal("CSS", { supports: () => true });
  expect(observeScrollFade(viewport, viewport)).toBeUndefined();
  expect(ResizeObserver).not.toHaveBeenCalled();

  vi.stubGlobal("ResizeObserver", undefined);
  vi.stubGlobal("CSS", undefined);
  expect(observeScrollFade(viewport, viewport)).toBeUndefined();
});
