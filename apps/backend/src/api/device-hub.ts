import * as api from "@shared/api/device-hub";
import { AppError } from "../lib/errors";
import { listHubDevices, startHubDevice } from "../services/device-hub/devices";
import { deviceHub, deviceSupport } from "../services/device-hub";
import { onFollow, openWith } from "../services/streams";
import { getConnection } from "../services/ws.service";
import { handle, type Caller } from "./registry";

function requireLocal(caller: Caller | undefined) {
  if (caller?.kind !== "window")
    throw new AppError(403, "Devices are available on this computer only.");
}

onFollow(api.deviceHubStatus, (scope, connectionId) => {
  requireLocal(getConnection(connectionId)?.caller);
  return deviceHub.follow(scope);
});
openWith(api.deviceHubStatus, () => [deviceHub.status]);

export default [
  handle(api.deviceSupport, (_, { caller }) => deviceSupport(caller.kind !== "window")),
  handle(api.deviceSetup, (_, { caller }) => {
    requireLocal(caller);
    return deviceHub.setupState();
  }),
  handle(api.deviceHubDevices, (_, { caller }) => {
    requireLocal(caller);
    return listHubDevices(deviceHub.endpoint);
  }),
  handle(api.startHubDevice, (input, { caller }) => {
    requireLocal(caller);
    return startHubDevice(deviceHub.endpoint, input, input.boot);
  }),
  handle(api.retryDeviceHub, (_, { caller }) => {
    requireLocal(caller);
    deviceHub.retry();
  }),
];
