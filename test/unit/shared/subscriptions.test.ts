import { describe, expect, it } from "vitest";
import { chatSubscription } from "@/features/subscriptions/chatSubscription";
import { usageFill } from "@/features/subscriptions/UsageLine";
import { resetTime } from "@/shared/lib/formatters";
import { canRun, chipLimits, limitsFor, planName, type Subscription } from "@shared/subscriptions";

const now = Date.UTC(2026, 11, 28, 10, 0);
const HOUR = 3_600_000;

function subscription(over: Partial<Subscription> = {}): Subscription {
  return {
    id: "cli:claude-code",
    harness: "claude-code",
    name: "This computer",
    state: "ready",
    isDefault: true,
    limits: [],
    ...over,
  };
}
const used = (hours: number | undefined, week: number | undefined, fable?: number) =>
  subscription({
    limits: [
      { id: "five_hour", label: "5h", usedPercent: hours, resetsAt: now + HOUR },
      { id: "seven_day", label: "Week", usedPercent: week, resetsAt: now + 90 * HOUR },
      ...(fable === undefined
        ? []
        : [{ id: "seven_day:fable", label: "Fable", model: "Fable", usedPercent: fable }]),
    ],
  });
const lines = (entry: Subscription, model?: string) => {
  const { lines, named } = chipLimits(entry, model, now);
  return [lines.map((limit) => limit.label), named?.label];
};

describe("what the composer's chip shows", () => {
  it("draws the full week over a model's own week, only on that model", () => {
    expect(lines(used(38, 61, 84), "claude-fable-5-2")).toEqual([["Week", "Fable"], undefined]);
    expect(lines(used(38, 61, 84), "claude-opus-5-6")).toEqual([["Week"], undefined]);
  });

  it("draws the window closest to its end where one line is enough", () => {
    expect(lines(used(70, 20))).toEqual([["5h"], undefined]);
    expect(lines(used(20, 70))).toEqual([["Week"], undefined]);
  });

  it("names the 5h window when it runs out before both lines", () => {
    expect(lines(used(95, 61, 84), "claude-fable-5-2")).toEqual([["Week", "Fable"], "5h"]);
    // Not yet close, or a line already shows something closer.
    expect(lines(used(79, 10, 20), "claude-fable-5-2")).toEqual([["Week", "Fable"], undefined]);
    expect(lines(used(85, 10, 90), "claude-fable-5-2")).toEqual([["Week", "Fable"], undefined]);
  });

  it("never draws an unknown window as empty", () => {
    expect(lines(used(undefined, undefined))).toEqual([[], undefined]);
    expect(lines(used(undefined, 40))).toEqual([["Week"], undefined]);
  });

  it("drops a reading from before a reset that has passed", () => {
    expect(limitsFor(used(100, 40), undefined, now + 2 * HOUR).map((l) => l.label)).toEqual([
      "Week",
    ]);
  });
});

it("a used-up model window stops only that model", () => {
  const entry = used(10, 50, 100);
  expect(canRun(entry, "claude-fable-5-2", now)).toBe(false);
  expect(canRun(entry, "claude-opus-5-6", now)).toBe(true);
  expect(canRun({ ...entry, state: "signed_out" }, "claude-opus-5-6", now)).toBe(false);
});

describe("which subscription a chat runs on", () => {
  const pair = (harness: Subscription["harness"]) => [
    subscription({ id: "a", harness, name: "A" }),
    subscription({ id: "b", harness, name: "B", isDefault: false }),
  ];
  const codex = pair("codex-app-server");
  const claude = pair("claude-code");

  it("starts on the default, and the person's pick wins", () => {
    const harness = "codex-app-server";
    expect(chatSubscription(codex, { harness }).current?.id).toBe("a");
    expect(chatSubscription(codex, { harness, picked: "b" }).current?.id).toBe("b");
    expect(chatSubscription(codex, { harness, picked: "b", stored: "a" }).current?.id).toBe("b");
  });

  it("keeps a started Claude chat on its own", () => {
    const started = { harness: "claude-code", stored: "a", started: true } as const;
    expect(chatSubscription(claude, { ...started, picked: "b" })).toMatchObject({
      fixed: true,
      current: { id: "a" },
    });
    expect(
      chatSubscription(codex, { ...started, harness: "codex-app-server", picked: "b" })
    ).toMatchObject({ fixed: false, current: { id: "b" } });
  });

  it("keeps a Codex chat from before subscriptions on the terminal's login", () => {
    const harness = "codex-app-server";
    const terminal = subscription({ id: `cli:${harness}`, harness, isDefault: false });
    expect(
      chatSubscription([terminal, ...codex], { harness, started: true, picked: "b" })
    ).toMatchObject({ fixed: true, current: { id: terminal.id } });
  });

  it("asks for another when the chat's was removed, and never falls back by itself", () => {
    const gone = chatSubscription(codex, { harness: "codex-app-server", stored: "gone" });
    expect(gone.current).toBeUndefined();
    expect(gone.unavailable).toMatch(/was removed/);
  });

  it("refuses an added one that is signed out, and leaves the terminal's to its agent", () => {
    const [a, b] = codex;
    const harness = "codex-app-server";
    const out = { ...a, state: "signed_out" } as const;
    const terminal = { ...out, id: `cli:${harness}` };
    expect(chatSubscription([out, b], { harness }).unavailable).toMatch(/A is signed out/);
    expect(chatSubscription([terminal, b], { harness }).unavailable).toBeUndefined();
  });

  it("has none for an agent without any", () => {
    expect(chatSubscription(codex, { harness: "gemini" })).toEqual({ options: [], fixed: false });
  });
});

it("leaves the vendor out of a plan's name", () => {
  expect(planName(subscription({ plan: "Claude Max" }))).toBe("Max");
  expect(planName(subscription({ plan: "ChatGPT Pro" }))).toBe("Pro");
  expect(planName(subscription({ plan: "ChatGPT" }))).toBe("ChatGPT");
  expect(planName(subscription())).toBeUndefined();
});

it("a line is solid only when all is used, and flat only when none is", () => {
  expect(usageFill(0, 14)).not.toContain("gradient");
  expect(usageFill(100, 14)).toBe("currentColor");
  expect(usageFill(140, 14)).toBe("currentColor");
  // The melt shortens near both ends, so the last percents still move.
  expect(usageFill(3, 14)).toContain("6%");
  expect(usageFill(97, 14)).toContain("6%");
});

it("says how long while it is near, then the day, then the date", () => {
  expect(resetTime(now + 35 * 60_000, now)).toBe("in 35m");
  expect(resetTime(now + 84 * 60_000, now)).toBe("in 1h 24m");
  expect(resetTime(now + 60 * HOUR, now)).toMatch(/^\w{3} \d{2}:\d{2}/);
  expect(resetTime(now + 200 * HOUR, now)).toMatch(/\d/);
});
