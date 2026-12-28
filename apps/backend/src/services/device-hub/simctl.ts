import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { createBackendChildEnv } from "@shared/lib/child-env";
import { simulatorEnv } from "./xcode-env";

const exec = promisify(execFile);

// simctl also accepts selectors such as "all" in place of a UDID.
export const simulatorId = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

/** Allocated blocks in the default device set, measured only when Settings asks. */
export async function simulatorBytes(udids: string[]) {
  if (!udids.length) return 0;
  if (!udids.every((id) => simulatorId.test(id))) return null;
  const root = join(homedir(), "Library/Developer/CoreSimulator/Devices");
  try {
    const paths: string[] = [];
    for (const id of udids) {
      const path = join(root, id);
      try {
        await access(path);
        paths.push(path);
      } catch (error) {
        // Xcode may already have removed this copy. Other failures make the total unreliable.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    if (!paths.length) return 0;
    const { stdout } = await exec("/usr/bin/du", ["-sk", ...paths], { timeout: 30_000 });
    const sizes = stdout
      .trim()
      .split("\n")
      .map((line) => parseInt(line, 10));
    return sizes.length === paths.length && sizes.every(Number.isFinite)
      ? sizes.reduce((sum, size) => sum + size, 0) * 1024
      : null;
  } catch {
    return null;
  }
}

export function simctl(args: string[], { timeout = 5000 } = {}) {
  return exec("xcrun", ["simctl", ...args], {
    env: simulatorEnv(createBackendChildEnv()),
    // The full inventory includes the device types supported by every runtime.
    maxBuffer: 16 * 1024 * 1024,
    timeout,
  });
}

export function shutDownSimulator(udid: string) {
  return simctl(["shutdown", udid], { timeout: 60_000 });
}

export async function readXcode() {
  if (process.platform !== "darwin") return { available: false, version: null };
  try {
    const { stdout } = await exec("xcrun", ["--find", "simctl"], {
      env: simulatorEnv(createBackendChildEnv()),
      timeout: 5000,
    });
    const plist = resolve(dirname(stdout.trim()), "../../../Info.plist");
    const version = await exec(
      "/usr/bin/plutil",
      ["-extract", "CFBundleShortVersionString", "raw", plist],
      { timeout: 5000 }
    ).then(
      ({ stdout }) => stdout.trim() || null,
      () => null
    );
    return { available: true, version };
  } catch {
    return { available: false, version: null };
  }
}

interface SimctlDevice {
  udid: string;
  name: string;
  state: string;
  isAvailable: boolean;
  deviceTypeIdentifier?: string;
}

async function inventory(...sections: string[]) {
  const { stdout } = await simctl(["list", ...sections, "-j"], { timeout: 30_000 });
  return JSON.parse(stdout) as {
    devices: Record<string, SimctlDevice[]>;
    runtimes?: { identifier: string; version: string }[];
  };
}

/** Cleanup also needs the devices whose runtime is no longer installed. */
export async function deviceSets() {
  return Object.entries((await inventory("devices")).devices);
}

export async function listDevices() {
  // A device-specific build can end in e.g. "-iPhone19-4". Keep that identifier
  // for creation, but group devices by the version Xcode reports in the same list.
  const { devices, runtimes } = await inventory();
  const versions = new Map(runtimes?.map((r) => [r.identifier, r.version]));
  return Object.entries(devices)
    .filter(([runtime]) => runtime.startsWith("com.apple.CoreSimulator.SimRuntime.iOS-"))
    .flatMap(([runtimeIdentifier, rows]) => {
      const version =
        versions.get(runtimeIdentifier) ??
        runtimeIdentifier.match(/iOS-(\d+(?:-\d+)*)/)?.[1].replaceAll("-", ".");
      return rows
        .filter((d) => d.isAvailable)
        .map((d) => ({ ...d, runtimeIdentifier, runtime: version ? "iOS " + version : "iOS" }));
    });
}

/** launchd_sim is a new process on each boot. The UDID survives the reboot. */
export async function bootIdentity(udid: string) {
  const { stdout } = await simctl(["spawn", udid, "launchctl", "managerpid"]);
  const pid = Number(stdout.trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}
