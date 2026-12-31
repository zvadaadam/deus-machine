/** The device on screen: how it looks, and what an agent is doing with it. */
import { z } from "zod";
import { out, read, write } from "./op";
import { stream } from "./stream";

const device = z.object({
  workspaceId: z.string().min(1),
  platform: z.enum(["ios", "android"]),
  deviceId: z.string().min(1).max(256),
});
/** By what it keeps: a simulator's UDID, an emulator's name. A serial can pass to another emulator. */
const keptDevice = device.omit({ deviceId: true }).extend({ identity: z.string().min(1).max(256) });
const textSize = z.enum(["standard", "large", "largest"]);

export interface DeviceLook {
  dark: boolean;
  /** Null while the device is set to a size Deus does not offer. */
  text: z.infer<typeof textSize> | null;
}

export const deviceLook = read({
  name: "deviceLook",
  input: keptDevice,
  output: out<DeviceLook>(),
});

export const setDeviceLook = write({
  name: "setDeviceLook",
  input: keptDevice.extend({ dark: z.boolean().optional(), text: textSize.optional() }),
  output: out<void>(),
});

/** Opens an iOS Simulator in Xcode’s own window. */
export const openSimulator = write({
  name: "openSimulator",
  input: device.omit({ platform: true }),
  output: out<void>(),
});

/** In the device’s own coordinates: points on iOS, pixels on Android. */
export interface DeviceTouch {
  id: string;
  x: number;
  y: number;
  /** Where a swipe ended. */
  to?: { x: number; y: number };
}

export interface DeviceUse {
  /** The chat whose agent has the device. Null when it cannot be told from others at work here. */
  sessionId: string | null;
  touch: DeviceTouch | null;
  /** When the recording it is making began. */
  recordingSince: number | null;
}

/** Null while no agent has the device. */
export const deviceUse = stream({
  name: "deviceUse",
  scope: device,
  event: out<DeviceUse | null>(),
});
