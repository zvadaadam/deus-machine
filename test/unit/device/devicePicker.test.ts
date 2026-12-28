import { expect, it } from "vitest";
import type { HubDevice, HubInventory } from "@shared/types/device-hub";
import { deviceGroups, modelGroups, deviceLabel } from "@/features/device/DevicePicker";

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

it("lists iPhones then iPads, preserving the ordinary runtime first within each family", () => {
  const model = (name: string, family: "iPhone" | "iPad") => ({
    name,
    family,
    deviceType: name,
    runtime: "27",
  });
  const groups = [
    {
      version: "iOS 27.2",
      models: [
        model("iPad mini", "iPad"),
        model("iPhone 18", "iPhone"),
        model("iPad Air", "iPad"),
        model("iPhone SE", "iPhone"),
        { ...model("iPhone Duo", "iPhone"), runtime: "27-2-iPhone19-4" },
      ],
    },
    { version: "iOS 26.4", models: [model("iPhone 17", "iPhone")] },
  ];
  expect(
    modelGroups(groups).map(({ version, models }) => [version, ...models.map(({ name }) => name)])
  ).toEqual([
    ["iOS 27.2", "iPhone 18", "iPhone SE", "iPhone Duo", "iPad mini", "iPad Air"],
    ["iOS 26.4", "iPhone 17"],
  ]);
});

it("identifies which of two identically named workspace phones will be erased", () => {
  const twins = ["111111", "222222"].map((id) =>
    ios("000" + id, "iOS 27.2", { owner: { kind: "workspace" } })
  );
  expect(deviceLabel(twins[1], twins)).toBe("iPhone 17 Pro · 222222");
  expect(deviceLabel(twins[1], twins.slice(1))).toBe("iPhone 17 Pro");
});
