import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { inventoryOptions, recoveryMs } from "@/features/device/deviceQueries";
import { canClearMissingDevice, needsRecoveryPoll } from "@/features/device/devices";

const call = vi.hoisted(() => {
  // Without a window nothing polls.
  vi.stubGlobal("window", new EventTarget());
  return vi.fn();
});
vi.mock("@/platform/ws", () => ({ call }));
vi.mock("@/shared/config/api.config", () => ({ getBaseURL: async () => "" }));

it.each([
  ["ios:A0-B0", true, true, null, null, true],
  ["ios:A0-B0", true, true, "simctl timed out", null, false],
  ["ios:A0-B0", true, false, null, "SDK missing", true],
  ["ios:A0-B0", true, true, "simctl timed out", "SDK missing", false],
  ["ios:A0-B0", false, true, null, "Xcode probe failed", false],
  ["ios:A0-B0", false, false, null, null, false],
  ["android:Pixel", true, true, null, null, true],
  ["android:Pixel", false, true, "simctl timed out", null, true],
  ["android:Pixel", true, true, null, "SDK missing", false],
  ["android:Pixel", true, true, "simctl timed out", "SDK missing", false],
  ["android:Pixel", true, false, null, null, false],
] as const)(
  "%s with iOS/Android available %s/%s and detail %s/%s → clear %s",
  (key, iosAvailable, androidAvailable, ios, android, clear) => {
    const inventory = {
      devices: [],
      available: { ios: iosAvailable, android: androidAvailable },
      detail: { ios, android },
    };
    expect(canClearMissingDevice(key, inventory)).toBe(clear);
    // Even a complete list can predate a show. Keep looking during bounded recovery.
    expect(needsRecoveryPoll(key, inventory)).toBe(true);
  }
);

it.each([true, false])("polls for a listed device only until it boots (booted %s)", (booted) => {
  const device = { platform: "ios", id: "A0-B0", name: "iPhone", version: "27", booted } as const;
  expect(
    needsRecoveryPoll("ios:A0-B0", {
      devices: [device],
      available: { ios: true, android: false },
      detail: { ios: null, android: null },
    })
  ).toBe(!booted);
});

it("looks for a device that is off every 2.5 seconds, for 30 seconds", async () => {
  vi.useFakeTimers();
  const device = { platform: "ios", id: "A0-B0", name: "iPhone", version: "27", booted: false };
  const available = { ios: true, android: false };
  call.mockResolvedValue({ devices: [device], available, detail: { ios: null, android: null } });
  const options = inventoryOptions("shop", "hub", "ios:A0-B0", Date.now() + recoveryMs);
  const stop = new QueryObserver(new QueryClient(), options).subscribe(() => {});
  const reads = 1 + recoveryMs / 2500;
  try {
    await vi.advanceTimersByTimeAsync(recoveryMs);
    expect(call).toHaveBeenCalledTimes(reads);
    await vi.advanceTimersByTimeAsync(recoveryMs);
    expect(call).toHaveBeenCalledTimes(reads);
  } finally {
    stop();
    vi.useRealTimers();
  }
});
