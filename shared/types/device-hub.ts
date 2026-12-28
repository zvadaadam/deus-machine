export const HUB_STREAM_MODE = "webrtc";
export const SIMULATOR_IDLE_MINUTES = 30;
export const SIMULATOR_LIMIT = 3;

export type HubStatus =
  | { phase: "idle" | "installing" | "starting" }
  | { phase: "ready"; instance: string }
  | { phase: "error"; message: string; detail: string };

/** Relative to the local workspace that asked for the inventory. */
export type SimulatorOwner =
  | { kind: "workspace" }
  | { kind: "other"; name: string }
  | { kind: "personal" };

export interface HubDevice {
  platform: "ios" | "android";
  id: string;
  name: string;
  version: string;
  booted: boolean;
  /** Only iOS simulators can belong to a workspace. */
  owner?: SimulatorOwner;
}

export function deviceIdentity(device: HubDevice) {
  return device.platform === "ios" ? device.id : device.name;
}

export function deviceFlags(device: Pick<HubDevice, "platform" | "id">) {
  return `--platform ${device.platform} ${device.platform === "ios" ? "--udid" : "--serial"} ${device.id}`;
}

/** DeviceOpen starts its reply with the label for the chat card, followed by instructions. */
export function openedDeviceLabel(answer: string) {
  return answer.split("\n", 1)[0] || undefined;
}

export interface HubInventory {
  devices: HubDevice[];
  available: { ios: boolean; android: boolean };
  detail: Record<HubDevice["platform"], string | null>;
}

export interface SimulatorModel {
  name: string;
  family: "iPhone" | "iPad";
  deviceType: string;
  runtime: string;
}

export interface SimulatorModelGroup {
  version: string;
  models: SimulatorModel[];
}

export interface DeviceSetup {
  setup: "new" | "working" | "ready" | "failed";
  error: string | null;
}

export type DeviceSupport =
  | { liveView: "remote" }
  | {
      liveView: "available" | "unsupported" | "no-runtime";
      xcode: { available: boolean; version: string | null };
      android: boolean;
      hubVersion: string;
      agentDeviceVersion: string;
    };
