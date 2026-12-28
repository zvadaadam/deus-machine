import { expect, it, vi } from "vitest";
import { listDevices } from "../../../src/services/device-hub/simctl";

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
