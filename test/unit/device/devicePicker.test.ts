import { expect, it } from "vitest";
import type { HubDevice, HubInventory } from "@shared/types/device-hub";
import { deviceGroups } from "@/features/device/DevicePicker";

const ios = (id: string, version: string, rest: Partial<HubDevice> = {}): HubDevice => ({
  platform: "ios",
  id,
  name: "iPhone 17 Pro",
  version,
  booted: false,
  owner: { kind: "personal" },
  ...rest,
});
const pixel: HubDevice = {
  platform: "android",
  id: "emulator-5554",
  name: "Pixel_10",
  version: "Android 16",
  booted: true,
};

it("puts this workspace first, then what runs, then the newest, and other workspaces last", () => {
  const inventory: HubInventory = {
    devices: [
      ios("other", "iOS 27.0", { booted: true, owner: { kind: "other", name: "Shop" } }),
      ios("old", "iOS 9.3"),
      ios("new", "iOS 26.4"),
      ios("on", "iOS 26.4", { booted: true }),
      ios("mine", "iOS 27.0", { booted: true, owner: { kind: "workspace" } }),
      pixel,
    ],
    available: { ios: true, android: true },
    detail: { ios: null, android: null },
  };
  const ids = (shown: HubInventory) =>
    deviceGroups(shown).map(([group, devices]) => [group, devices.map(({ id }) => id)]);
  expect(ids(inventory)).toEqual([
    ["This workspace", ["mine"]],
    ["Running now", ["on", "emulator-5554"]],
    ["iOS 26.4", ["new"]],
    ["iOS 9.3", ["old"]],
    ["In other workspaces · choose one to get your own", ["other"]],
  ]);
  const noAndroid = { ...inventory, available: { ios: true, android: false } };
  expect(ids(noAndroid)[1]).toEqual(["Running now", ["on"]]);
});
