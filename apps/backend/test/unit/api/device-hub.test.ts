import { describe, expect, it, vi } from "vitest";
import * as api from "@shared/api/device-hub";
import handlers from "../../../src/api/device-hub";
import { deviceHub } from "../../../src/services/device-hub";
import { subscribe } from "../../../src/services/streams";
import { operations } from "../../helpers";

vi.mock("../../../src/services/ws.service", () => ({
  getConnection: () => ({ caller: { kind: "relay-device", deviceId: "phone" } }),
  sendFrame: vi.fn(),
}));

describe("Device Hub access", () => {
  it("refuses a relay subscription before starting the installer", () => {
    const follow = vi.spyOn(deviceHub, "follow");
    expect(() =>
      subscribe("relay", "sub", api.deviceHubStatus, {
        workspaceId: "w",
        deviceId: null,
        platform: null,
        displayedInstance: null,
      })
    ).toThrow("on this computer");
    expect(() =>
      subscribe("relay", "power", api.simulatorPower, { workspaceId: "w", deviceId: "a" })
    ).toThrow("on this computer");
    expect(follow).not.toHaveBeenCalled();
  });

  it.each([
    { kind: "local-device", deviceId: "phone" },
    { kind: "relay-device", deviceId: "phone" },
  ] as const)("answers remote Settings without host details for %o", async (caller) => {
    const call = operations(handlers, caller);
    expect(await call(api.deviceSupport, {})).toEqual({
      liveView: "remote",
    });
    await expect(call(api.deviceSetup)).rejects.toThrow("on this computer");
    await expect(call(api.workspaceSimulators)).rejects.toThrow("on this computer");
    await expect(call(api.workspaceSimulatorBytes)).rejects.toThrow("on this computer");
    await expect(call(api.deleteWorkspaceSimulators, { confirmed: [] })).rejects.toThrow(
      "on this computer"
    );
  });

  it("refuses device operations from a paired viewer", async () => {
    const call = operations(handlers, { kind: "local-device", deviceId: "phone" });
    await expect(call(api.deviceHubDevices, { workspaceId: "w" })).rejects.toThrow(
      "on this computer"
    );
    await expect(
      call(api.createWorkspaceSimulator, { workspaceId: "w", sourceId: "a" })
    ).rejects.toThrow("on this computer");
    await expect(
      call(api.startHubDevice, {
        workspaceId: "w",
        platform: "android",
        identity: "phone",
        boot: true,
      })
    ).rejects.toThrow("on this computer");
    await expect(
      call(api.shutDownHubDevice, { workspaceId: "w", platform: "ios", identity: "a" })
    ).rejects.toThrow("on this computer");
    await expect(call(api.retryDeviceHub, {})).rejects.toThrow("on this computer");
  });
});
