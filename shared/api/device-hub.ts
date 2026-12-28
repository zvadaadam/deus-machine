import { z } from "zod";
import type {
  DeviceSetup,
  DeviceSupport,
  HubDevice,
  HubInventory,
  HubStatus,
  SimulatorModelGroup,
} from "../types/device-hub";
import { live, out, read, write } from "./op";
import { stream, type ScopeOf } from "./stream";

export const deviceSupport = read({ name: "deviceSupport", output: out<DeviceSupport>() });

export const deviceSetup = live({ name: "deviceSetup", output: out<DeviceSetup>() });

export const deviceHubStatus = stream({
  name: "deviceHubStatus",
  scope: z.object({
    workspaceId: z.string().min(1),
    platform: z.enum(["ios", "android"]).nullable(),
    deviceId: z.string().min(1).max(256).nullable(),
    displayedInstance: z.string().nullable(),
  }),
  event: out<HubStatus>(),
});
export type HubView = ScopeOf<typeof deviceHubStatus>;

export const showDevice = stream({
  name: "showDevice",
  scope: z.object({ workspaceId: z.string().min(1) }),
  event: out<Pick<HubDevice, "platform" | "id">>(),
});

/** Changes observed by the hub while a pane follows this simulator. */
export const simulatorPower = stream({
  name: "simulatorPower",
  scope: z.object({ workspaceId: z.string().min(1), deviceId: z.string().min(1).max(256) }),
  event: out<{ deviceId: string; booted: boolean }>(),
});

export const retryDeviceHub = write({ name: "retryDeviceHub", output: out<void>() });

export const deviceHubDevices = read({
  name: "deviceHubDevices",
  input: z.object({ workspaceId: z.string().min(1) }),
  output: out<HubInventory>(),
});

export const simulatorModels = read({
  name: "simulatorModels",
  output: out<SimulatorModelGroup[]>(),
});

const workspaceId = z.string().min(1);
const identifier = z.string().min(1).max(256);
export const createWorkspaceSimulator = write({
  name: "createWorkspaceSimulator",
  input: z.union([
    z.strictObject({ workspaceId, sourceId: identifier }),
    z.strictObject({
      workspaceId,
      model: z.strictObject({ deviceType: identifier, runtime: identifier }),
    }),
  ]),
  output: out<HubDevice>(),
});

export const eraseWorkspaceSimulator = write({
  name: "eraseWorkspaceSimulator",
  input: z.strictObject({ workspaceId, udid: identifier }),
  output: out<void>(),
});

export const workspaceSimulators = live({
  name: "workspaceSimulators",
  output: out<{ udids: string[]; pending: number; deleting: boolean }>(),
});

export const workspaceSimulatorBytes = read({
  name: "workspaceSimulatorBytes",
  output: out<number | null>(),
});

export const deleteWorkspaceSimulators = write({
  name: "deleteWorkspaceSimulators",
  input: z.object({ confirmed: z.array(z.string()) }),
  output: out<void>(),
});

const hubDeviceTarget = z.object({
  workspaceId: z.string().min(1),
  platform: z.enum(["ios", "android"]),
  identity: z.string().min(1),
});

export const startHubDevice = write({
  name: "startHubDevice",
  input: hubDeviceTarget.extend({ boot: z.boolean() }),
  output: out<HubDevice>(),
});

export const shutDownHubDevice = write({
  name: "shutDownHubDevice",
  input: hubDeviceTarget,
  output: out<void>(),
});
