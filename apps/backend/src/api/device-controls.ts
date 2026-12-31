import * as api from "@shared/api/device-controls";
import type { ScopeOf } from "@shared/api/stream";
import { openSimulator, readLook, setLook } from "../services/device-controls";
import {
  requireLocalWorkspace,
  requireSimulatorAccess,
} from "../services/device-hub/workspace-simulators";
import { deviceUseNow, followDeviceUse } from "../services/device-use";
import { onFollow, openWith } from "../services/streams";
import { getConnection } from "../services/ws.service";
import { requireLocal } from "./device-hub";
import { handle, type Caller } from "./registry";

/** A window of this computer, and a device its workspace may use. */
function requireDevice(
  caller: Caller | undefined,
  { workspaceId, platform, deviceId }: ScopeOf<typeof api.deviceUse>
) {
  requireLocal(caller);
  requireLocalWorkspace(workspaceId);
  if (platform === "ios") requireSimulatorAccess(workspaceId, deviceId);
}

onFollow(api.deviceUse, (device, connectionId) => {
  requireDevice(getConnection(connectionId)?.caller, device);
  return followDeviceUse(device);
});
openWith(api.deviceUse, (device) => [deviceUseNow(api.deviceUse.scope.parse(device))]);

export default [
  handle(api.deviceLook, (device, { caller }) => {
    requireDevice(caller, { ...device, deviceId: device.identity });
    return readLook(device);
  }),
  handle(api.setDeviceLook, (look, { caller }) => {
    requireDevice(caller, { ...look, deviceId: look.identity });
    return setLook(look);
  }),
  handle(api.openSimulator, ({ workspaceId, deviceId }, { caller }) => {
    requireDevice(caller, { workspaceId, platform: "ios", deviceId });
    return openSimulator(deviceId);
  }),
];
