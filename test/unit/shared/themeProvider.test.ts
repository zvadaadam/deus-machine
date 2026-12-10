import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider, useTheme } from "@/shared/theme/ThemeProvider";

describe("ThemeProvider", () => {
  let root: Root;
  let storage: Map<string, string>;
  let darkMatches: boolean;
  let listeners: Set<() => void>;
  let addCount: number;
  let removeCount: number;
  let classSet: Set<string>;
  let themeSwitchCalls: number;
  let currentTheme!: ReturnType<typeof useTheme>;

  function Probe() {
    currentTheme = useTheme();
    return null;
  }

  function emitOsTheme(dark: boolean) {
    darkMatches = dark;
    for (const listener of Array.from(listeners)) listener();
  }

  beforeEach(() => {
    storage = new Map();
    darkMatches = false;
    listeners = new Set();
    addCount = 0;
    removeCount = 0;
    classSet = new Set();
    themeSwitchCalls = 0;

    const mockStorage = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, value);
      },
      removeItem: (key: string) => {
        storage.delete(key);
      },
    };
    const mockDocumentElement = {
      setAttribute: (name: string) => {
        if (name === "data-theme-switching") themeSwitchCalls++;
      },
      removeAttribute: vi.fn(),
      classList: {
        remove: (...names: string[]) => names.forEach((n) => classSet.delete(n)),
        add: (...names: string[]) => names.forEach((n) => classSet.add(n)),
      },
    };
    const mockWindow = Object.assign(new EventTarget(), {
      HTMLIFrameElement: class {},
      document: { documentElement: mockDocumentElement },
      matchMedia: () => ({
        get matches() {
          return darkMatches;
        },
        addEventListener: (_type: string, cb: () => void) => {
          addCount++;
          listeners.add(cb);
        },
        removeEventListener: (_type: string, cb: () => void) => {
          removeCount++;
          listeners.delete(cb);
        },
      }),
    });

    vi.stubGlobal("window", mockWindow);
    vi.stubGlobal("localStorage", mockStorage);
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    root = createRoot(Object.assign(new EventTarget(), { nodeType: 9 }) as Document);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  it("reflects OS theme changes that happened while pinned to Light/Dark upon switching back to System", () => {
    act(() => {
      root.render(createElement(ThemeProvider, null, createElement(Probe)));
    });
    expect(currentTheme.actualTheme).toBe("light");
    expect(classSet.has("light")).toBe(true);

    // Pin explicitly to light, then OS switches to dark while pinned.
    act(() => currentTheme.setTheme("light"));
    expect(currentTheme.actualTheme).toBe("light");

    act(() => emitOsTheme(true));
    // Still light while pinned, and no extra DOM class switch occurred.
    expect(currentTheme.actualTheme).toBe("light");

    // Returning to system must immediately observe the live dark OS preference.
    act(() => currentTheme.setTheme("system"));
    expect(currentTheme.actualTheme).toBe("dark");
    expect(classSet.has("dark")).toBe(true);
    expect(classSet.has("light")).toBe(false);
  });

  it("applies DOM theme class once per OS change without detaching/reattaching matchMedia listener", () => {
    act(() => {
      root.render(createElement(ThemeProvider, null, createElement(Probe)));
    });
    const addsAfterMount = addCount;
    const removesAfterMount = removeCount;
    themeSwitchCalls = 0;

    act(() => emitOsTheme(true));
    expect(currentTheme.actualTheme).toBe("dark");
    expect(themeSwitchCalls).toBe(1);
    expect(addCount).toBe(addsAfterMount);
    expect(removeCount).toBe(removesAfterMount);
  });
});
