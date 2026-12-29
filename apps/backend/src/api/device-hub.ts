import * as api from "@shared/api/device-hub";
import { AppError } from "../lib/errors";
import {
  eraseWorkspaceSimulator,
  listHubDevices,
  shutDownHubDevice,
  startHubDevice,
} from "../services/device-hub/devices";
import { deviceHub, deviceSupport } from "../services/device-hub";
import {
  deleteWorkspaceSimulators,
  runSimulatorAction,
  workspaceSimulators,
  workspaceSimulatorBytes,
} from "../services/device-hub/simulator-cleanup";
import {
  createWorkspaceSimulator,
  readSimulators,
  requireLocalWorkspace,
  requireSimulatorAccess,
  workspaceDevices,
} from "../services/device-hub/workspace-simulators";
import { onFollow, openWith } from "../services/streams";
import { getConnection } from "../services/ws.service";
import { handle, type Caller } from "./registry";

export function requireLocal(caller: Caller | undefined) {
  if (caller?.kind !== "window")
    throw new AppError(403, "Devices are available on this computer only.");
}

onFollow(api.deviceHubStatus, (scope, connectionId) => {
  requireLocal(getConnection(connectionId)?.caller);
  if (scope.platform === "ios" && scope.deviceId) {
    requireSimulatorAccess(scope.workspaceId, scope.deviceId);
  }
  return deviceHub.follow(scope);
});
openWith(api.deviceHubStatus, () => [deviceHub.status]);

onFollow(api.showDevice, (_, connectionId) => {
  requireLocal(getConnection(connectionId)?.caller);
  return () => {};
});

onFollow(api.simulatorPower, (scope, connectionId) => {
  requireLocal(getConnection(connectionId)?.caller);
  requireSimulatorAccess(scope.workspaceId, scope.deviceId);
  // The Device tab's hub subscription already owns the boot watcher.
  return () => {};
});
openWith(api.simulatorPower, ({ deviceId }) =>
  deviceId ? [{ deviceId, booted: !deviceHub.isStopped(deviceId) }] : []
);

export default [
  handle(api.deviceSupport, (_, { caller }) => deviceSupport(caller.kind !== "window")),
  handle(api.deviceSetup, (_, { caller }) => {
    requireLocal(caller);
    return deviceHub.setupState();
  }),
  handle(api.workspaceSimulators, (_, { caller }) => {
    requireLocal(caller);
    return workspaceSimulators();
  }),
  handle(api.workspaceSimulatorBytes, (_, { caller }) => {
    requireLocal(caller);
    return workspaceSimulatorBytes();
  }),
  handle(api.deleteWorkspaceSimulators, ({ confirmed }, { caller }) => {
    requireLocal(caller);
    deleteWorkspaceSimulators(confirmed, deviceHub.viewedSimulators());
  }),
  handle(api.deviceHubDevices, async ({ workspaceId }, { caller }) => {
    requireLocal(caller);
    requireLocalWorkspace(workspaceId);
    const inventory = await listHubDevices(deviceHub.endpoint);
    return { ...inventory, devices: workspaceDevices(workspaceId, inventory.devices) };
  }),
  handle(api.simulatorModels, async (_, { caller }) => {
    requireLocal(caller);
    return (await readSimulators()).groups;
  }),
  handle(api.eraseWorkspaceSimulator, ({ workspaceId, udid }, { caller, signal }) => {
    requireLocal(caller);
    requireLocalWorkspace(workspaceId);
    return eraseWorkspaceSimulator(deviceHub, workspaceId, udid, signal);
  }),
  handle(api.createWorkspaceSimulator, async (input, { caller }) => {
    requireLocal(caller);
    return (await createWorkspaceSimulator(input)).device;
  }),
  handle(api.startHubDevice, (input, { caller, signal }) => {
    requireLocal(caller);
    const start = () => {
      requireLocalWorkspace(input.workspaceId);
      return startHubDevice(deviceHub, input, signal);
    };
    return input.platform === "ios" ? runSimulatorAction(input.identity, start) : start();
  }),
  handle(api.shutDownHubDevice, (input, { caller, signal }) => {
    requireLocal(caller);
    const stop = async () => {
      requireLocalWorkspace(input.workspaceId);
      const endpoint = deviceHub.endpoint;
      const retired = await shutDownHubDevice(endpoint, input, signal);
      if (retired && endpoint === deviceHub.endpoint) deviceHub.forgetBoot(retired);
    };
    return input.platform === "ios" ? runSimulatorAction(input.identity, stop) : stop();
  }),
  handle(api.retryDeviceHub, (_, { caller }) => {
    requireLocal(caller);
    deviceHub.retry();
  }),
];
