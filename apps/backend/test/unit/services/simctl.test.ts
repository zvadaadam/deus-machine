import { expect, it, vi } from "vitest";
import { listDevices, simulatorInventory } from "../../../src/services/device-hub/simctl";

const exec = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: exec }));
vi.mock("../../../src/services/device-hub/xcode-env", () => ({ simulatorEnv: () => ({}) }));

it("joins devices to Xcode's runtime versions without losing the exact build identifier", async () => {
  const ios = "com.apple.CoreSimulator.SimRuntime.iOS-27-2";
  const specific = ios + "-iPhone19-4";
  const previous = "com.apple.CoreSimulator.SimRuntime.iOS-27-1";
  const missing = "com.apple.CoreSimulator.SimRuntime.iOS-26-4-iPhone18-1";
  const row = { name: "iPhone", state: "Shutdown", isAvailable: true };
  const stdout = JSON.stringify({
    runtimes: [
      { identifier: specific, version: "27.2", buildversion: "24B91016s" },
      { identifier: previous, version: "27.1.1" },
      { identifier: ios, version: "27.2", buildversion: "24B8117" },
    ],
    devices: {
      [ios]: [
        { ...row, udid: "a" },
        { ...row, udid: "gone", isAvailable: false },
      ],
      [specific]: [{ ...row, udid: "b" }],
      [previous]: [{ ...row, udid: "c" }],
      [missing]: [{ ...row, udid: "d" }],
      "com.apple.CoreSimulator.SimRuntime.tvOS-27-2": [{ ...row, udid: "tv" }],
    },
  });
  exec.mockImplementation((_, _args, _options, done) => done(null, { stdout }));
  expect(await listDevices()).toMatchObject([
    { udid: "a", runtime: "iOS 27.2", runtimeIdentifier: ios },
    { udid: "b", runtime: "iOS 27.2", runtimeIdentifier: specific },
    { udid: "c", runtime: "iOS 27.1.1", runtimeIdentifier: previous },
    { udid: "d", runtime: "iOS 26.4", runtimeIdentifier: missing },
  ]);
  expect(exec).toHaveBeenCalledExactlyOnceWith(
    "xcrun",
    ["simctl", "list", "-j"],
    expect.anything(),
    expect.any(Function)
  );
});

const runtime = "com.apple.CoreSimulator.SimRuntime.iOS-";
const type = (name: string, productFamily = "iPhone") => ({
  name,
  productFamily,
  identifier: "type-" + name,
});
const build = (
  version: string,
  suffix: string,
  ...supportedDeviceTypes: ReturnType<typeof type>[]
) => ({
  identifier: runtime + version.replace(".", "-") + suffix,
  version,
  isAvailable: true,
  supportedDeviceTypes,
});

it("groups only installed iPhones and iPads by version and preserves Xcode's order on ties", async () => {
  const phone = type("Pro"),
    pad = type("Air", "iPad");
  const stdout = JSON.stringify({
    devices: {},
    runtimes: [
      build("27.2", "", phone),
      build("27.10", "-special", pad),
      build("27.10", "", phone, type("Watch", "Watch")),
      { ...build("28.0", "", phone), isAvailable: false },
      { ...build("29", "", pad), identifier: "watchOS" },
    ],
  });
  exec.mockClear().mockImplementation((_, _args, _options, done) => done(null, { stdout }));
  expect((await simulatorInventory()).groups).toEqual([
    {
      version: "iOS 27.10",
      models: [
        { name: "Pro", family: "iPhone", deviceType: "type-Pro", runtime: runtime + "27-10" },
        { name: "Air", family: "iPad", deviceType: "type-Air", runtime: runtime + "27-10-special" },
      ],
    },
    {
      version: "iOS 27.2",
      models: [
        { name: "Pro", family: "iPhone", deviceType: "type-Pro", runtime: runtime + "27-2" },
      ],
    },
  ]);
  expect(exec).toHaveBeenCalledOnce();
});

it("prefers an ordinary build on a tie, keeping device-specific builds in Xcode's order regardless of size", async () => {
  const runtimes = [
    build("27.2", "-iPhone19-4", type("Duo")),
    build("27.2", "", type("Pro")),
    build("27.2", "-iPhone19-3", type("Air"), type("Mini")),
  ];
  exec.mockImplementation((_, _args, _options, done) =>
    done(null, { stdout: JSON.stringify({ devices: {}, runtimes }) })
  );
  const { groups } = await simulatorInventory();
  expect(groups[0].models.map(({ name }) => name)).toEqual(["Pro", "Duo", "Air", "Mini"]);
});

it("offers the ordinary build first even when Xcode lists the Duo build first on iOS 27.2", async () => {
  const phones = [
    type("iPhone 18 Pro"),
    ...Array.from({ length: 32 }, (_, i) => type("iPhone " + i)),
  ];
  const duo = type("iPhone Duo");
  const specific = build("27.2", "-iPhone19-4", duo);
  const ordinary = build("27.2", "", ...phones);
  const runtimes = [build("27.0", "", ...phones), build("27.1", "", duo), specific, ordinary];
  const stdout = JSON.stringify({ devices: {}, runtimes });
  exec.mockImplementation((_, _args, _options, done) => done(null, { stdout }));
  const { groups } = await simulatorInventory();
  expect(groups.map(({ version, models }) => [version, models.length])).toEqual([
    ["iOS 27.2", 34],
    ["iOS 27.1", 1],
    ["iOS 27.0", 33],
  ]);
  expect(groups[0].models.map(({ name, runtime }) => [name, runtime])).toEqual([
    ...phones.map(({ name }) => [name, ordinary.identifier]),
    [duo.name, specific.identifier],
  ]);
});
