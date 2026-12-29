import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import {
  listHubDevices,
  shutDownHubDevice,
  startHubDevice,
} from "../../../src/services/device-hub/devices";
import { deviceToolchains, hasSimulatorToolchain } from "../../../src/services/device-hub/support";
import { listDevices, simctl } from "../../../src/services/device-hub/simctl";

vi.mock("../../../src/services/device-hub/support", () => ({
  deviceToolchains: vi.fn(),
  hasSimulatorToolchain: vi.fn(),
}));
vi.mock("../../../src/services/device-hub/simctl", () => ({
  listDevices: vi.fn(),
  simctl: vi.fn(),
}));

vi.mock("../../../src/services/device-hub/workspace-simulators", () => ({
  requireSimulatorAccess: vi.fn(),
  simulatorForControl: (_workspace: string, device: unknown) => device,
}));

const hub = { origin: "http://127.0.0.1:4000", token: "test-device-hub" };
const service = { endpoint: hub, simulators: { boot: vi.fn(), started: vi.fn() } };
const ios = {
  physical: false,
  id: "00000000-0000-4000-8000-00000000000A",
  name: "iPhone",
  version: "iOS 27",
  platform: "ios",
  booted: false,
} as const;
const android = {
  physical: false,
  id: "Pixel",
  name: "Pixel",
  version: "36",
  platform: "android",
  booted: false,
} as const;
const sim = {
  udid: ios.id,
  name: ios.name,
  runtime: ios.version,
  state: "Shutdown",
  deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17",
  runtimeIdentifier: "com.apple.CoreSimulator.SimRuntime.iOS-27-0",
  isAvailable: true,
};
const startIos = { workspaceId: "w", platform: "ios", identity: ios.id, boot: true } as const;
const startAndroid = {
  workspaceId: "w",
  platform: "android",
  identity: android.name,
  boot: true,
} as const;
const inventory = { simulators: [ios], emulators: [android], errors: [] };
const fetch = vi.fn();
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", fetch);
  vi.mocked(deviceToolchains).mockResolvedValue({
    androidSdk: "/fixture/sdk",
    xcode: { available: true, version: null },
    installer: true,
  });
  vi.mocked(hasSimulatorToolchain).mockResolvedValue(true);
  vi.mocked(listDevices).mockResolvedValue([]);
});
afterEach(() => vi.unstubAllGlobals());

describe("Device inventory and startup", () => {
  it("uses Xcode's version even for a running phone the hub already lists", async () => {
    vi.mocked(listDevices).mockResolvedValue([{ ...sim, runtime: "iOS 27.2.1" }]);
    fetch.mockResolvedValue(
      Response.json({
        ...inventory,
        simulators: [{ ...ios, booted: true, version: "iOS 27.2.iPhone19.4" }],
      })
    );
    expect((await listHubDevices(hub)).devices).toEqual([
      { ...ios, booted: true, version: "iOS 27.2.1" },
      android,
    ]);
  });

  it("adds only missing iOS simulators and reports independent platform readiness", async () => {
    vi.mocked(deviceToolchains).mockResolvedValue({
      androidSdk: null,
      xcode: { available: true, version: null },
      installer: true,
    });
    const udid = "00000000-0000-4000-8000-00000000000B";
    vi.mocked(listDevices).mockResolvedValue([sim, { ...sim, udid }]);
    fetch.mockResolvedValue(
      Response.json({
        ...inventory,
        emulators: [],
        errors: [{ message: "Could not list AVDs", error: "vendor diagnostic" }],
      })
    );
    const result = await listHubDevices(hub);
    expect(result.devices).toEqual([ios, expect.objectContaining({ id: udid, name: ios.name })]);
    expect(result.available).toEqual({ ios: true, android: false });
    expect(result.detail).toEqual({ ios: null, android: "Could not list AVDs\nvendor diagnostic" });
  });

  it("can list Android without Xcode and does not infer prerequisites from diagnostic text", async () => {
    vi.mocked(hasSimulatorToolchain).mockResolvedValue(false);
    fetch.mockResolvedValue(
      Response.json({ ...inventory, simulators: [], errors: [{ message: "ENOENT" }] })
    );
    expect(await listHubDevices(hub)).toEqual({
      devices: [android],
      available: { ios: false, android: true },
      detail: { ios: null, android: "ENOENT" },
    });
    expect(listDevices).not.toHaveBeenCalled();
  });

  it("shows the hub's devices and a diagnostic when simctl enumeration fails", async () => {
    vi.mocked(listDevices).mockRejectedValue(new Error("simctl timed out"));
    fetch.mockResolvedValue(
      Response.json({ ...inventory, simulators: [{ ...ios, version: "iOS 27.2.iPhone19.4" }] })
    );
    expect(await listHubDevices(hub)).toEqual({
      devices: [{ ...ios, version: "iOS 27.2" }, android],
      available: { ios: true, android: true },
      detail: { ios: "simctl timed out", android: null },
    });
  });

  it("boots a never-used simulator with simctl and attaches that UDID through the hub", async () => {
    fetch
      .mockResolvedValueOnce(Response.json({ ...inventory, simulators: [] }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.mocked(listDevices).mockResolvedValue([sim]);
    expect(await startHubDevice(service, startIos)).toMatchObject({
      id: ios.id,
      booted: true,
    });
    expect(simctl).toHaveBeenCalledWith(["boot", ios.id], { timeout: 90_000 });
    expect(service.simulators.boot).not.toHaveBeenCalled();
    expect(service.simulators.started).not.toHaveBeenCalled();
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      "/api/devices",
      "/vendor/serve-sim/grid/api/start",
    ]);
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ udid: ios.id });
  });

  it("reconnects only to a device that is already running", async () => {
    fetch.mockResolvedValueOnce(Response.json(inventory));
    await expect(startHubDevice(service, { ...startIos, boot: false })).rejects.toThrow(
      "The device is shut down."
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(simctl).not.toHaveBeenCalled();
  });

  it("boots a previously used simulator via the hub", async () => {
    fetch
      .mockResolvedValueOnce(Response.json(inventory))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    expect(await startHubDevice(service, startIos)).toEqual({
      ...ios,
      booted: true,
    });
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      "/api/devices",
      "/api/devices/boot",
      "/vendor/serve-sim/grid/api/start",
    ]);
    expect(simctl).not.toHaveBeenCalled();
  });

  it("filters physical phones and refuses to start them", async () => {
    const phone = { ...android, physical: true, id: "usb-123", name: "My phone", booted: true };
    const devices = { ...inventory, emulators: [phone, android] };
    fetch.mockImplementation(async () => Response.json(devices));
    expect((await listHubDevices(hub)).devices).toEqual([ios, android]);
    for (const identity of [phone.id, phone.name])
      await expect(startHubDevice(service, { ...startAndroid, identity })).rejects.toThrow(
        "Choose a device again"
      );
    expect(fetch.mock.calls.every(([url]) => new URL(url).pathname === "/api/devices")).toBe(true);
  });

  it("follows the AVD name across a serial change and refuses an unknown or ambiguous AVD", async () => {
    const running = { ...android, id: "emulator-5556", booted: true };
    const other = { ...running, name: "Tablet", id: "emulator-5554" };
    const unidentified = { ...running, name: "emulator-5558", id: "emulator-5558" };
    const target = { ...startAndroid, boot: false };
    for (const [emulators, identity] of [
      [[other, unidentified], android.name],
      [[other, unidentified], unidentified.id],
      [[running, { ...other, name: running.name }], running.name],
    ] as const) {
      fetch.mockResolvedValueOnce(Response.json({ ...inventory, emulators }));
      await expect(startHubDevice(service, { ...target, identity })).rejects.toThrow(
        "Choose a device again"
      );
    }
    fetch.mockResolvedValueOnce(Response.json({ ...inventory, emulators: [other, running] }));
    expect(await startHubDevice(service, target)).toEqual(running);
  });

  it("uses Android's running serial for capture and input", async () => {
    fetch
      .mockResolvedValueOnce(Response.json(inventory))
      .mockResolvedValueOnce(Response.json({ ok: true, serial: "emulator-5556" }))
      .mockResolvedValueOnce(
        Response.json({
          ...inventory,
          emulators: [{ ...android, booted: true, id: "emulator-5556" }],
        })
      );
    expect(await startHubDevice(service, startAndroid)).toEqual({
      ...android,
      id: "emulator-5556",
      booted: true,
    });
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

describe("explicit device shutdown", () => {
  const pixel = { ...android, booted: true, id: "emulator-5556" };

  it("uses the current serial for the chosen AVD and sends only the inventory target", async () => {
    fetch
      .mockResolvedValueOnce(Response.json({ ...inventory, emulators: [pixel] }))
      .mockResolvedValueOnce(Response.json({ ok: true, errors: [] }));
    await expect(shutDownHubDevice(hub, startAndroid)).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(2);
    const [url, options] = fetch.mock.lastCall!;
    expect(new URL(url).pathname).toBe("/api/devices/shutdown");
    expect(options.method).toBe("POST");
    expect(JSON.parse(options.body)).toEqual({
      platform: "android",
      id: pixel.id,
      name: pixel.name,
    });
    expect(simctl).not.toHaveBeenCalled();
  });

  it("has serve-sim shut an iPhone down, which closes its input channel too", async () => {
    fetch
      .mockResolvedValueOnce(
        Response.json({ ...inventory, simulators: [{ ...ios, booted: true }] })
      )
      .mockResolvedValueOnce(Response.json({ ok: true }));
    await expect(shutDownHubDevice(hub, startIos)).resolves.toBe(ios.id);
    const [url, options] = fetch.mock.lastCall!;
    expect(new URL(url).pathname).toBe("/vendor/serve-sim/grid/api/shutdown");
    expect(JSON.parse(options.body)).toEqual({ udid: ios.id });
  });

  it("does nothing when already stopped, including a fresh simulator only Xcode knows", async () => {
    fetch
      .mockResolvedValueOnce(Response.json(inventory))
      .mockResolvedValueOnce(Response.json({ ...inventory, simulators: [] }));
    vi.mocked(listDevices).mockResolvedValue([sim]);
    await expect(shutDownHubDevice(hub, startAndroid)).resolves.toBeUndefined();
    await expect(shutDownHubDevice(hub, startIos)).resolves.toBeUndefined();
    expect(fetch.mock.calls.map(([, options]) => options.method)).toEqual(["GET", "GET"]);
    expect(simctl).not.toHaveBeenCalled();
  });

  it("refuses a missing, physical or ambiguous emulator without shutting anything down", async () => {
    for (const emulators of [
      [],
      [{ ...pixel, physical: true }],
      [pixel, { ...pixel, id: "emulator-5554" }],
    ]) {
      fetch.mockResolvedValueOnce(Response.json({ ...inventory, emulators }));
      await expect(shutDownHubDevice(hub, startAndroid)).rejects.toThrow("Choose a device again");
    }
    expect(fetch.mock.calls.every(([, options]) => options.method === "GET")).toBe(true);
  });

  it("never retries a refused shutdown or a lost reply", async () => {
    const running = () => Response.json({ ...inventory, emulators: [pixel] });
    fetch
      .mockResolvedValueOnce(running())
      .mockResolvedValueOnce(Response.json({ ok: false, errors: [{ message: "Still running" }] }))
      .mockResolvedValueOnce(running())
      .mockRejectedValueOnce(new Error("Lost reply"));
    await expect(shutDownHubDevice(hub, startAndroid)).rejects.toMatchObject({
      message: "The device could not shut down.",
      details: "Still running",
    });
    await expect(shutDownHubDevice(hub, startAndroid)).rejects.toThrow("did not answer");
    expect(fetch.mock.calls.map(([, options]) => options.method)).toEqual([
      "GET",
      "POST",
      "GET",
      "POST",
    ]);
  });
});

describe("bounded device startup recovery", () => {
  const refused = () => Response.json({ ok: false, error: "The helper failed to initialize." });
  const paths = () => fetch.mock.calls.map(([url]) => new URL(url).pathname);
  const list = "/api/devices";
  const boot = "/api/devices/boot";
  const stream = "/vendor/serve-sim/grid/api/start";

  it("rechecks a rejected boot and skips the second boot if the simulator is already running", async () => {
    fetch
      .mockResolvedValueOnce(Response.json(inventory))
      .mockResolvedValueOnce(refused())
      .mockResolvedValueOnce(
        Response.json({ ...inventory, simulators: [{ ...ios, booted: true }] })
      )
      .mockResolvedValueOnce(Response.json({ ok: true }));
    expect(await startHubDevice(service, startIos)).toMatchObject({ id: ios.id, booted: true });
    expect(paths()).toEqual([list, boot, list, stream]);
  });

  it("does not start a simulator that shut down between connection attempts", async () => {
    fetch
      .mockResolvedValueOnce(
        Response.json({ ...inventory, simulators: [{ ...ios, booted: true }] })
      )
      .mockResolvedValueOnce(refused())
      .mockResolvedValueOnce(Response.json(inventory));
    await expect(startHubDevice(service, { ...startIos, boot: false })).rejects.toThrow(
      "shut down"
    );
    expect(paths()).toEqual([list, stream, list]);
    expect(simctl).not.toHaveBeenCalled();
  });

  it("retries the stream only if the simulator is still running after a successful boot", async () => {
    fetch
      .mockResolvedValueOnce(Response.json(inventory))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(refused())
      .mockResolvedValueOnce(
        Response.json({ ...inventory, simulators: [{ ...ios, booted: true }] })
      )
      .mockResolvedValueOnce(Response.json({ ok: true }));
    expect(await startHubDevice(service, startIos)).toMatchObject({ id: ios.id, booted: true });
    expect(paths()).toEqual([list, boot, stream, list, stream]);
  });

  it("retries a first boot rejected by Xcode only after verifying the simulator is still off", async () => {
    fetch
      .mockResolvedValueOnce(Response.json({ ...inventory, simulators: [] }))
      .mockResolvedValueOnce(Response.json({ ...inventory, simulators: [] }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.mocked(listDevices).mockResolvedValue([sim]);
    vi.mocked(simctl)
      .mockRejectedValueOnce(Object.assign(new Error("Boot failed"), { code: 1 }))
      .mockResolvedValueOnce({ stdout: "", stderr: "" });
    expect(await startHubDevice(service, startIos)).toMatchObject({ id: ios.id, booted: true });
    expect(simctl).toHaveBeenCalledTimes(2);
    expect(listDevices).toHaveBeenCalledTimes(3);
    expect(paths()).toEqual([list, list, stream]);
  });

  it("does not repeat a timed-out Xcode boot even when the list still reports Shutdown", async () => {
    fetch.mockResolvedValueOnce(Response.json({ ...inventory, simulators: [] }));
    vi.mocked(listDevices).mockResolvedValue([sim]);
    vi.mocked(simctl).mockRejectedValueOnce(Object.assign(new Error("Timeout"), { code: null }));
    await expect(startHubDevice(service, startIos)).rejects.toThrow("could not boot");
    expect(simctl).toHaveBeenCalledOnce();
    expect(paths()).toEqual([list]);
  });

  it("spends at most one retry across boot and stream and reports the last diagnostic", async () => {
    fetch
      .mockResolvedValueOnce(Response.json(inventory))
      .mockResolvedValueOnce(refused())
      .mockResolvedValueOnce(Response.json(inventory))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(refused());
    await expect(startHubDevice(service, startIos)).rejects.toMatchObject({
      message: expect.stringContaining("tried twice"),
      details: "The helper failed to initialize.",
    });
    expect(paths()).toEqual([list, boot, list, boot, stream]);
  });

  it("never resends a boot whose reply was lost", async () => {
    fetch
      .mockResolvedValueOnce(Response.json(inventory))
      .mockRejectedValueOnce(new Error("lost reply"));
    await expect(startHubDevice(service, startIos)).rejects.toThrow("did not answer");
    expect(paths()).toEqual([list, boot]);
  });

  it("does not retry after the original caller leaves", async () => {
    const controller = new AbortController();
    fetch.mockResolvedValueOnce(Response.json(inventory)).mockImplementationOnce(() => {
      controller.abort();
      return refused();
    });
    await expect(startHubDevice(service, startIos, controller.signal)).rejects.toThrow(
      "could not start"
    );
    expect(paths()).toEqual([list, boot]);
  });

  it("does not boot again if the caller leaves during the inventory recheck", async () => {
    const controller = new AbortController();
    fetch
      .mockResolvedValueOnce(Response.json(inventory))
      .mockResolvedValueOnce(refused())
      .mockImplementationOnce(() => {
        controller.abort();
        return Response.json(inventory);
      });
    await expect(startHubDevice(service, startIos, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(paths()).toEqual([list, boot, list]);
  });
});
