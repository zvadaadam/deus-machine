import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TerminalOutput } from "@shared/api/terminal";

const followers = vi.hoisted(() => new Set<(event: TerminalOutput) => void>());
vi.mock("../../../src/services/streams", () => ({
  publish: (_stream: unknown, _scope: unknown, event: TerminalOutput) =>
    followers.forEach((follower) => follower(event)),
}));

import { TerminalFeed } from "../../../src/services/terminal-feed";

const KB = 1024;

/** A terminal whose screen is everything it ever printed, so that a window's is easy to compare. */
function open() {
  let all = "";
  let next = 0;
  const batches: string[] = [];
  const feed = new TerminalFeed(
    "t",
    () => ({ type: "screen", cols: 80, rows: 24, data: all }),
    (text) => batches.push(text)
  );
  return {
    feed,
    all: () => all,
    batches,
    /** Print this many characters, none like those before them. */
    print(length: number) {
      let text = "";
      while (text.length < length) text += `${next++} `;
      all += text;
      feed.print(text);
    },
    attach() {
      const events: TerminalOutput[] = [];
      const window = { shown: "", events };
      const draw = (event: TerminalOutput) => {
        events.push(event);
        if (event.type === "screen") window.shown = event.data;
        if (event.type === "data") window.shown += event.data;
      };
      draw(feed.open());
      followers.add(draw);
      return window;
    },
  };
}
const kinds = (events: TerminalOutput[]) => events.map(({ type }) => type);

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  followers.clear();
  vi.useRealTimers();
});

describe("a terminal's feed", () => {
  it("sends the first output at once and gathers what follows", () => {
    const terminal = open();
    const window = terminal.attach();
    terminal.print(4);
    expect(window.shown).toBe(terminal.all());
    for (let i = 0; i < 20; i++) terminal.print(4);
    expect(kinds(window.events)).toEqual(["screen", "data"]);
    vi.advanceTimersByTime(10);
    expect(kinds(window.events)).toEqual(["screen", "data", "data"]);
    expect(window.shown).toBe(terminal.all());
  });

  it("does not wait for a large batch", () => {
    const terminal = open();
    const window = terminal.attach();
    terminal.print(4);
    terminal.print(65 * KB);
    expect(window.shown).toBe(terminal.all());
  });

  it("gives a window that arrives the screen, and those here what was pending first", () => {
    const terminal = open();
    const early = terminal.attach();
    terminal.print(4);
    terminal.print(4);
    const late = terminal.attach();
    expect(kinds(late.events)).toEqual(["screen"]);
    expect(kinds(early.events)).toEqual(["screen", "data", "data"]);
    terminal.print(4);
    vi.advanceTimersByTime(10);
    expect(early.shown).toBe(terminal.all());
    expect(late.shown).toBe(terminal.all());
  });

  it("says a new size after the output printed at the old one", () => {
    const terminal = open();
    const window = terminal.attach();
    terminal.print(4);
    terminal.print(4);
    terminal.feed.resized(100, 30);
    expect(window.events.slice(1).map(({ type }) => type)).toEqual(["data", "data", "size"]);
    expect(window.events.at(-1)).toEqual({ type: "size", cols: 100, rows: 30 });
  });

  it("sends its screen now and then while it prints too fast to follow, then output again", () => {
    const terminal = open();
    const window = terminal.attach();
    // Two megabytes a second, for two seconds.
    for (let ms = 0; ms < 2_000; ms += 10) {
      terminal.print(20 * KB);
      vi.advanceTimersByTime(10);
    }
    const flooded = window.events.length;
    expect(kinds(window.events).filter((type) => type === "screen").length).toBeLessThan(6);
    expect(flooded).toBeLessThan(40);
    vi.advanceTimersByTime(60_000);
    expect(window.shown).toBe(terminal.all());

    window.events.length = 0;
    terminal.print(4);
    expect(kinds(window.events)).toEqual(["data"]);
    expect(window.shown).toBe(terminal.all());
  });

  it("loses and doubles nothing, whenever a window arrives in or around a flood", () => {
    const terminal = open();
    const windows: ReturnType<typeof terminal.attach>[] = [];
    // Quiet, a flood, quiet, a longer flood, quiet: a window arrives every 90 ms.
    const rate = (ms: number) =>
      (ms > 300 && ms < 1_200) || (ms > 2_200 && ms < 3_900) ? 12 * KB : 6;
    for (let ms = 0; ms < 5_400; ms += 10) {
      if (ms % 90 === 0) windows.push(terminal.attach());
      terminal.print(rate(ms));
      vi.advanceTimersByTime(10);
    }
    vi.advanceTimersByTime(60_000);
    terminal.print(6);
    vi.advanceTimersByTime(10);
    expect(windows).toHaveLength(60);
    const all = terminal.all();
    expect(windows.findIndex(({ shown }) => shown !== all)).toBe(-1);
    // What listens for a server's address hears it all, flood or not.
    expect(terminal.batches.join("")).toBe(all);
  });

  it("is silent once closed", () => {
    const terminal = open();
    const window = terminal.attach();
    terminal.print(600 * KB);
    terminal.print(4);
    const sent = window.events.length;
    terminal.feed.close();
    vi.advanceTimersByTime(60_000);
    expect(window.events).toHaveLength(sent);
  });
});
