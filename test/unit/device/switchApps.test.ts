import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { switchApps } from "@/features/device/usePhoneClient";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("goes up from the bottom edge, rests and lets go where there is no Home button", async () => {
  const client = { pressButton: vi.fn(), sendTouch: vi.fn() };
  const done = switchApps(client, true);
  await vi.runAllTimersAsync();
  await done;
  const touches = client.sendTouch.mock.calls.map(([touch]) => touch);
  expect(touches[0]).toEqual({ phase: "begin", x: 0.5, y: 0.99 });
  expect(touches.at(-1)).toEqual({ phase: "end", x: 0.5, y: 0.6 });
  // It never rests in one place, or iOS goes Home.
  const rest = touches.slice(-31, -1).map(({ y }) => y);
  expect(Math.max(...rest) - Math.min(...rest)).toBeLessThan(0.01);
  expect(rest.every((y, i) => y !== rest[i + 1])).toBe(true);
  expect(client.pressButton).not.toHaveBeenCalled();
});

it("presses the button elsewhere", async () => {
  const client = { pressButton: vi.fn(), sendTouch: vi.fn() };
  await switchApps(client, false);
  expect(client.pressButton).toHaveBeenCalledWith("appSwitcher");
  expect(client.sendTouch).not.toHaveBeenCalled();
});
