import { z } from "zod";
import type { api, ParsedInputOf } from "@shared/api";
import { getErrorMessage } from "@shared/lib/errors";
import { deviceIdentity, type HubDevice, type HubInventory } from "@shared/types/device-hub";
import { AppError, ConflictError } from "../../lib/errors";
import { agentHoldsSimulator } from "../device-use";
import { deviceSets, listDevices, shutDownSimulator, simctl } from "./simctl";
import { runSimulatorAction, workingWorkspaces } from "./simulator-cleanup";
import { deviceToolchains, hasSimulatorToolchain } from "./support";
import {
  requireLocalWorkspace,
  requireOwnSimulator,
  requireSimulatorAccess,
  simulatorForControl,
  simulatorIdsFor,
} from "./workspace-simulators";
import type { DeviceHub, HubEndpoint } from "./manager";

const device = z.object({
  id: z.string(),
  name: z.string(),
  version: z.string(),
  platform: z.enum(["ios", "android"]),
  booted: z.boolean(),
  physical: z.boolean(),
});
const errors = z.array(z.object({ message: z.string(), error: z.string().nullish() }));
const inventory = z.object({ simulators: z.array(device), emulators: z.array(device), errors });
const action = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  errors: errors.optional(),
  serial: z.string().optional(),
});

function toolDetail(issues: z.infer<typeof errors>) {
  return issues
    .flatMap((issue) => [issue.message, issue.error])
    .filter(Boolean)
    .join("\n");
}

export async function request(
  hub: HubEndpoint | null,
  path: string,
  body?: object,
  timeoutMs = body ? 190_000 : 20_000
) {
  if (!hub) throw new ConflictError("Devices are not running.");
  try {
    const res = await fetch(hub.origin + path, {
      method: body ? "POST" : "GET",
      redirect: "error",
      headers: { authorization: `Bearer ${hub.token}`, "content-type": "application/json" },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (text.includes(hub.token)) throw new Error();
    const value: unknown = JSON.parse(text);
    if (!res.ok && !action.safeParse(value).success) throw new Error();
    return value;
  } catch {
    throw new AppError(502, "The device service did not answer.");
  }
}

async function iosDevices(): Promise<HubDevice[]> {
  const all = await listDevices();
  return all.map((sim) => ({
    platform: "ios",
    id: sim.udid,
    name: sim.name,
    version: sim.runtime,
    booted: sim.state === "Booted",
  }));
}

async function listSimulators() {
  const available = await hasSimulatorToolchain();
  if (available) {
    try {
      return { available, devices: await iosDevices(), detail: null };
    } catch (error) {
      return { available, devices: [], detail: getErrorMessage(error) };
    }
  }
  return { available, devices: [], detail: null };
}

async function hubInventory(hub: HubEndpoint | null) {
  const list = inventory.parse(await request(hub, "/api/devices"));
  // Expo includes hardware suffixes such as ".iPhone19.4". A start or a
  // partial inventory may have only this label, without Xcode's runtime list.
  const simulators = list.simulators
    .filter((d) => !d.physical)
    .map((d) => ({ ...d, version: d.version.match(/^iOS \d+(?:\.\d+)*/)?.[0] ?? d.version }));
  const virtual = list.emulators.filter((d) => !d.physical);
  // Expo falls back to the serial as the name if adb cannot identify the running AVD.
  const emulators = virtual.filter(
    (d) =>
      d.name.trim() &&
      (!d.booted || d.name !== d.id) &&
      virtual.filter((other) => other.name === d.name).length === 1
  );
  return { ...list, simulators, emulators };
}

export async function listHubDevices(hub: HubEndpoint | null): Promise<HubInventory> {
  const [list, ios, { androidSdk }] = await Promise.all([
    hubInventory(hub),
    listSimulators(),
    deviceToolchains(),
  ]);
  // Use Xcode's version even for previously booted devices already known to Expo.
  const simulators = new Map<string, HubDevice>(list.simulators.map((sim) => [sim.id, sim]));
  for (const sim of ios.devices) {
    const known = simulators.get(sim.id);
    simulators.set(sim.id, known ? { ...known, version: sim.version } : sim);
  }
  return {
    devices: [...simulators.values(), ...list.emulators],
    available: { ios: ios.available, android: androidSdk !== null },
    detail: { ios: ios.detail, android: toolDetail(list.errors) || null },
  };
}

type Target = ParsedInputOf<typeof api.shutDownHubDevice>;
type Start = ParsedInputOf<typeof api.startHubDevice>;

// Resolve against current inventory before every operation. Android serials
// can change, and the displayed name of a workspace simulator omits its suffix.
export async function resolveDevice(hub: HubEndpoint | null, target: Target) {
  // Refuse before discovery. Check the returned row again with its name after the read.
  if (target.platform === "ios") requireSimulatorAccess(target.workspaceId, target.identity);
  const list = await hubInventory(hub);
  const matches = (d: HubDevice) =>
    target.platform === "ios"
      ? d.id.toUpperCase() === target.identity.toUpperCase()
      : deviceIdentity(d) === target.identity;
  const known = (target.platform === "ios" ? list.simulators : list.emulators).find(matches);
  let selected: HubDevice | undefined = known;
  if (!selected && target.platform === "ios") {
    const ios = await listSimulators();
    if (!ios.available) throw new ConflictError("iOS Simulators need Xcode.");
    if (ios.detail) throw new AppError(503, "iOS simulators could not be listed.", ios.detail);
    selected = ios.devices.find(matches);
  }
  if (!selected || selected.platform !== target.platform)
    throw new ConflictError("This device is no longer available. Choose a device again.");

  const device =
    selected.platform === "ios" ? simulatorForControl(target.workspaceId, selected) : selected;
  return { device, row: selected, inHub: !!known };
}

function actionDetail(result: z.infer<typeof action>) {
  return [result.error, toolDetail(result.errors ?? [])].filter(Boolean).join("\n");
}

/** Return the UDID only when serve-sim confirmed retiring its input channel. */
export async function shutDownHubDevice(
  hub: HubEndpoint | null,
  target: Target,
  signal?: AbortSignal
): Promise<string | undefined> {
  const { row } = await resolveDevice(hub, target);
  if (!row.booted) return;
  signal?.throwIfAborted();
  return shutDownViaHub(hub, row);
}

async function shutDownViaHub(
  hub: HubEndpoint | null,
  { platform, id, name }: Pick<HubDevice, "platform" | "id"> & { name?: string }
) {
  // serve-sim closes its input channel with the simulator. The hub's own route leaves that open,
  // and after the next boot it takes taps and drops them.
  const [path, body] =
    platform === "ios"
      ? ["/vendor/serve-sim/grid/api/shutdown", { udid: id }]
      : ["/api/devices/shutdown", { platform, id, name }];
  // They wait up to a minute for exit. Never repeat a shutdown.
  const result = action.parse(await request(hub, path, body, 70_000));
  if (!result.ok) throw new ConflictError("The device could not shut down.", actionDetail(result));
  if (platform === "ios") return id;
}

/** Retire input through serve-sim when available. Never start a hub just to stop a copy. */
async function shutDownCopy(hub: Pick<DeviceHub, "endpoint">, id: string) {
  const endpoint = hub.endpoint;
  if (endpoint) await shutDownViaHub(endpoint, { platform: "ios", id });
  else await shutDownSimulator(id);
  return endpoint;
}

export async function shutDownWorkspaceSimulator(
  hub: Pick<DeviceHub, "endpoint" | "retireAfterShutdown">,
  id: string
) {
  const endpoint = await runSimulatorAction(id, async () => {
    try {
      return await shutDownCopy(hub, id);
    } catch (error) {
      // An external shutdown makes simctl shutdown fail. Only a confirmed
      // Shutdown ends tracking, and it says nothing about the input channel.
      const sets = await deviceSets().catch(() => []);
      const row = sets
        .flatMap(([, rows]) => rows)
        .find((d) => d.udid.toUpperCase() === id.toUpperCase());
      if (row?.state !== "Shutdown") throw error;
      return null;
    }
  });
  if (endpoint && endpoint === hub.endpoint) hub.retireAfterShutdown(id);
}

export function shutDownArchivedSimulators(hub: DeviceHub, workspaceIds: string[]) {
  for (const id of simulatorIdsFor(workspaceIds)) {
    void shutDownWorkspaceSimulator(hub, id)
      .then(() => hub.simulators.stopped(id))
      .catch(() => {}); // A failed shutdown must not block archive.
  }
}

export function eraseWorkspaceSimulator(
  hub: DeviceHub,
  workspaceId: string,
  udid: string,
  signal?: AbortSignal
) {
  const id = requireOwnSimulator(workspaceId, udid);
  function check() {
    signal?.throwIfAborted();
    requireLocalWorkspace(workspaceId);
    requireOwnSimulator(workspaceId, id);
    if (workingWorkspaces().has(workspaceId) || agentHoldsSimulator(id)) {
      throw new ConflictError(
        "Wait for chats and agent-device sessions in this workspace to finish before erasing the simulator."
      );
    }
  }
  return runSimulatorAction(id, async () => {
    check();
    try {
      const row = (await deviceSets()).flatMap(([, rows]) => rows).find((d) => d.udid === id);
      if (!row)
        throw new ConflictError("Xcode could not find this simulator. Choose another device.");
      let endpoint: HubEndpoint | null = null;
      if (row.state !== "Shutdown") {
        check();
        endpoint = await shutDownCopy(hub, id);
      }
      if (endpoint && endpoint === hub.endpoint) hub.forgetBoot(id);
      else hub.simulators.stopped(id);
      check();
      await simctl(["erase", id], { timeout: 90_000 });
    } catch (error) {
      if (error instanceof AppError || signal?.aborted) throw error;
      throw new AppError(
        503,
        "Xcode couldn’t erase the simulator. Check its state and try again.",
        getErrorMessage(error)
      );
    }
  });
}

// Only a negative answer is retryable. A timeout, a lost reply or an
// ambiguous target must never replay a write.
class StartRefused extends ConflictError {}

async function perform(hub: HubEndpoint | null, path: string, body: object) {
  const result = action.parse(await request(hub, path, body));
  if (!result.ok) throw new StartRefused("The device could not start.", actionDetail(result));
  return result;
}

export async function bootSimulator(id: string) {
  // A simulator that has never booted has no hub inventory entry.
  try {
    await simctl(["boot", id], { timeout: 90_000 });
  } catch (error) {
    const current = await listDevices().catch(() => []);
    const state = current.find((sim) => sim.udid === id)?.state;
    if (state === "Booted" || state === "Booting") return;
    if (
      state === "Shutdown" &&
      error instanceof Error &&
      "code" in error &&
      typeof error.code === "number"
    ) {
      throw new StartRefused("The simulator could not boot.", getErrorMessage(error));
    }
    throw new ConflictError("The simulator could not boot.", getErrorMessage(error));
  }
}

type StartService = {
  endpoint: HubEndpoint | null;
  simulators: Pick<DeviceHub["simulators"], "boot" | "started">;
};

async function ensureRunning(
  { endpoint, simulators }: StartService,
  target: Start,
  signal?: AbortSignal
): Promise<HubDevice> {
  const { device, row, inHub } = await resolveDevice(endpoint, target);
  if (device.booted) {
    if (device.owner?.kind === "workspace") simulators.started(device.id);
    return device;
  }
  if (!target.boot) throw new ConflictError("The device is shut down.");
  signal?.throwIfAborted();
  if (device.platform === "android") {
    const result = await perform(endpoint, "/api/devices/boot", row);
    const running = (await hubInventory(endpoint)).emulators.find(
      (d) => d.booted && d.name === target.identity
    );
    if (!running || (result.serial && result.serial !== running.id))
      throw new ConflictError(
        "The running emulator could not be identified. Choose a device again."
      );
    return running;
  }
  const boot = async () => {
    if (inHub) await perform(endpoint, "/api/devices/boot", row);
    else await bootSimulator(device.id);
  };
  if (device.owner?.kind === "workspace")
    await simulators.boot(target.workspaceId, device.id, "person", boot, signal);
  else await boot();
  return { ...device, booted: true };
}

export async function startHubDevice(
  { endpoint, simulators }: StartService,
  target: Start,
  signal?: AbortSignal
) {
  // serve-sim's grid start can also boot a stopped simulator. After a
  // rejected stream start, recheck the device with boot disabled.
  let boot = target.boot;
  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted();
    try {
      const device = await ensureRunning({ endpoint, simulators }, { ...target, boot }, signal);
      if (device.platform === "ios") {
        signal?.throwIfAborted();
        boot = false;
        await perform(endpoint, "/vendor/serve-sim/grid/api/start", { udid: device.id });
      }
      return device;
    } catch (error) {
      if (!(error instanceof StartRefused) || signal?.aborted) throw error;
      if (attempt === 2)
        throw new ConflictError("Deus tried twice but couldn’t start the device.", error.details);
    }
  }
}
