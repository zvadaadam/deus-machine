/** Dark mode, text size, and Xcode's own window for the device in the Device tab. */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { ParsedInputOf } from "@shared/api";
import type * as api from "@shared/api/device-controls";
import { getErrorMessage } from "@shared/lib/errors";
import { AppError, ConflictError } from "../lib/errors";
import { deviceHub } from "./device-hub";
import { request, resolveDevice } from "./device-hub/devices";
import { simctl } from "./device-hub/simctl";
import { simulatorEnv } from "./device-hub/xcode-env";

const exec = promisify(execFile);

/** What iOS calls each size, and how much Android enlarges the text. */
const sizes = {
  standard: { ios: "large", android: 1 },
  large: { ios: "extra-extra-extra-large", android: 1.15 },
  largest: { ios: "accessibility-extra-extra-extra-large", android: 1.3 },
} as const;
const sizeOf = (platform: "ios" | "android", value: unknown) =>
  (Object.keys(sizes) as (keyof typeof sizes)[]).find((size) => sizes[size][platform] === value) ??
  null;

async function simulator(udid: string, ...option: string[]) {
  try {
    return (await simctl(["ui", udid, ...option])).stdout.trim();
  } catch (error) {
    throw new AppError(503, "The simulator did not answer.", getErrorMessage(error));
  }
}

const answer = z.object({
  ok: z.literal(true),
  night: z.string().optional(),
  fontScale: z.object({ scale: z.number().nullish() }).optional(),
});
async function emulator(serial: string, setting: "uimode" | "font-scale", body?: object) {
  const url = `/vendor/serve-emu/api/${setting}?device=${encodeURIComponent(serial)}`;
  const reply = answer.safeParse(await request(deviceHub.endpoint, url, body, 20_000));
  if (!reply.success) throw new AppError(503, "The emulator did not answer.");
  return reply.data;
}

type Device = ParsedInputOf<typeof api.deviceLook>;

async function serialOf(device: Device) {
  const { row } = await resolveDevice(deviceHub.endpoint, device);
  if (!row.booted) throw new ConflictError("The emulator is not running.");
  return row.id;
}

export async function readLook(device: Device): Promise<api.DeviceLook> {
  const { platform, identity } = device;
  if (platform === "ios") {
    const [appearance, size] = await Promise.all([
      simulator(identity, "appearance"),
      simulator(identity, "content_size"),
    ]);
    return { dark: appearance === "dark", text: sizeOf(platform, size) };
  }
  const serial = await serialOf(device);
  const [{ night }, { fontScale }] = await Promise.all([
    emulator(serial, "uimode"),
    emulator(serial, "font-scale"),
  ]);
  return { dark: night === "yes", text: sizeOf(platform, fontScale?.scale) };
}

export async function setLook({ dark, text, ...device }: ParsedInputOf<typeof api.setDeviceLook>) {
  if (device.platform === "ios") {
    const udid = device.identity;
    if (dark !== undefined) await simulator(udid, "appearance", dark ? "dark" : "light");
    if (text) await simulator(udid, "content_size", sizes[text].ios);
  } else {
    const serial = await serialOf(device);
    if (dark !== undefined) await emulator(serial, "uimode", { night: dark ? "yes" : "no" });
    if (text) await emulator(serial, "font-scale", { scale: sizes[text].android });
  }
}

/** Xcode shows a simulator in Device Hub. Before Xcode 27 that was Simulator. */
export async function openSimulator(udid: string) {
  try {
    const developer =
      simulatorEnv().DEVELOPER_DIR ??
      (await exec("/usr/bin/xcode-select", ["-p"], { timeout: 5000 })).stdout.trim();
    const hub = path.join(developer, "../Applications/DeviceHub.app");
    const app = existsSync(hub)
      ? [hub, `devices://device/open?id=${encodeURIComponent(udid)}`]
      : [path.join(developer, "Applications/Simulator.app"), "--args", "-CurrentDeviceUDID", udid];
    await exec("/usr/bin/open", ["-a", ...app], { timeout: 20_000 });
  } catch (error) {
    throw new AppError(503, "Xcode could not open its simulator window.", getErrorMessage(error));
  }
}
