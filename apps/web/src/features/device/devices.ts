import { deviceIdentity, type HubDevice, type HubInventory } from "@shared/types/device-hub";

export const deviceKey = (device: HubDevice) => device.platform + ":" + deviceIdentity(device);

/** Other workspaces' models can be copied, but their screens cannot be attached. */
export function usableDevices(inventory: HubInventory | undefined) {
  return (
    inventory?.devices.filter((device) =>
      device.platform === "ios" ? device.owner?.kind !== "other" : inventory.available.android
    ) ?? []
  );
}

/** Prefer this workspace's data even when a personal simulator is already running. */
export function defaultDevice(devices: HubDevice[]) {
  const own = devices.filter((d) => d.owner?.kind === "workspace");
  const candidates = own.length ? own : devices;
  const first = candidates.find((d) => d.booted) ?? candidates[0];
  if (first?.platform !== "ios") return first;
  return candidates
    .filter((d) => d.platform === "ios")
    .sort(
      (a, b) =>
        b.version.localeCompare(a.version, undefined, { numeric: true }) ||
        Number(b.booted) - Number(a.booted)
    )[0];
}

/** A confirmed start or live frame can override stale boot state, never another owner's claim. */
export function withSimulator(inventory: HubInventory, simulator: HubDevice): HubInventory {
  const index = inventory.devices.findIndex((d) => d.platform === "ios" && d.id === simulator.id);
  if (inventory.devices[index]?.owner?.kind === "other") return inventory;
  const devices = [...inventory.devices];
  if (index === -1) devices.push(simulator);
  else {
    // Keep Xcode's version even when the hub reports a different one on start.
    devices[index] = { ...simulator, version: devices[index].version };
  }
  return { ...inventory, devices };
}

export function canClearMissingDevice(key: string, { available, detail }: HubInventory) {
  return (["ios", "android"] as const).some(
    (platform) => key.startsWith(platform + ":") && available[platform] && detail[platform] === null
  );
}

export function needsRecoveryPoll(key: string, inventory: HubInventory) {
  const device = inventory.devices.find((d) => deviceKey(d) === key);
  return device
    ? !device.booted && device.owner?.kind !== "other"
    : !canClearMissingDevice(key, inventory);
}

export const deviceSetup = {
  ios: {
    label: "Install Xcode",
    url: "https://apps.apple.com/app/xcode/id497799835",
    create: "Create an iOS Simulator in Xcode’s Window → Devices and Simulators.",
  },
  android: {
    label: "Install Android Studio and create a virtual device",
    url: "https://developer.android.com/studio",
    create: "Create and start a virtual device in Android Studio’s Device Manager.",
  },
} as const;
