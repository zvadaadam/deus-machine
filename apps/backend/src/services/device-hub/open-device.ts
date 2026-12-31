import { showDevice } from "@shared/api/device-hub";
import { deviceFlags, type HubDevice } from "@shared/types/device-hub";
import { getDatabase } from "../../lib/database";
import { AppError, ConflictError } from "../../lib/errors";
import { publish } from "../streams";
import { deviceHub } from "./index";
import { bootSimulator, listHubDevices } from "./devices";
import { runSimulatorAction } from "./simulator-cleanup";
import { hasSimulatorToolchain } from "./support";
import {
  createWorkspaceSimulator,
  readSimulators,
  requireLocalWorkspace,
  requireOwnSimulator,
  simulatorForControl,
  simulatorIdsFor,
} from "./workspace-simulators";

function answer(device: HubDevice, created = false) {
  const state = created ? "New workspace simulator with nothing installed." : "Existing device.";
  return `${device.name} (${device.version})\n${state} If agent-device is bound to another device, run \`agent-device close\` only if this chat opened it and has finished with it. If another chat is using it, wait or tell the person. Use only \`agent-device\` with \`${deviceFlags(device)}\`.`;
}

async function pick(workspaceId: string, model?: string, signal?: AbortSignal) {
  const { devices, groups } = await readSimulators();
  signal?.throwIfAborted();
  const choices = groups.flatMap((g) => g.models);
  const matching = choices.filter((m) =>
    model ? m.name.toLowerCase() === model.toLowerCase() : m.family === "iPhone"
  );
  // A rename in Xcode changes the label, never the model or the workspace.
  for (const id of simulatorIdsFor([workspaceId])) {
    const own = devices.find((d) => d.udid === id);
    if (!own || (model && !matching.some((m) => m.deviceType === own.deviceTypeIdentifier)))
      continue;
    return {
      device: simulatorForControl(workspaceId, {
        id,
        name: own.name,
        version: own.runtime,
        platform: "ios",
        booted: own.state === "Booted",
      }),
      created: false,
    };
  }
  if (!choices.length)
    throw new ConflictError("Install an iOS Simulator runtime in Xcode to open a device.");
  if (!matching.length)
    throw new ConflictError(
      "Choose one of the installed models. " + [...new Set(choices.map((m) => m.name))].join(", ")
    );
  const { deviceType, runtime } = matching[0];
  return createWorkspaceSimulator({ workspaceId, model: { deviceType, runtime } });
}

/** The tool can name a model. Only its session determines the workspace and the target. */
export async function openDevice(sessionId: string, model?: string, signal?: AbortSignal) {
  const chat = getDatabase()
    .prepare<
      [string],
      { workspace_id: string }
    >("SELECT workspace_id FROM sessions WHERE id=? AND provider_session_id IS NULL")
    .get(sessionId);
  if (!chat) throw new ConflictError("Open a chat in a local workspace to use DeviceOpen.");
  const workspaceId = chat.workspace_id;
  requireLocalWorkspace(workspaceId);
  signal?.throwIfAborted();

  let shown = !model && deviceHub.displayedDevice(workspaceId);
  for (let attempt = 0; shown; attempt++) {
    const { devices } = await listHubDevices(deviceHub.endpoint);
    signal?.throwIfAborted();
    requireLocalWorkspace(workspaceId);
    const current = deviceHub.displayedDevice(workspaceId);
    if (current?.id !== shown.id || current.platform !== shown.platform) {
      if (attempt || !current)
        throw new ConflictError("The device on screen changed. Try DeviceOpen again.");
      shown = current;
      continue;
    }
    const device = devices.find((d) => d.id === current.id && d.platform === current.platform);
    if (!device)
      throw new ConflictError("The device on screen is no longer available. Check the Device tab.");
    return answer(device.platform === "ios" ? simulatorForControl(workspaceId, device) : device);
  }
  if (!(await hasSimulatorToolchain()))
    throw new ConflictError(
      "DeviceOpen needs Xcode on this Mac. Install Xcode and an iOS Simulator runtime."
    );
  signal?.throwIfAborted();
  const { device, created } = await pick(workspaceId, model, signal);
  const { id, platform } = device;
  try {
    await runSimulatorAction(id, () =>
      deviceHub.simulators.boot(workspaceId, id, "agent", () => bootSimulator(id), signal)
    );
  } catch (error) {
    if (error instanceof AppError || signal?.aborted) throw error;
    throw new ConflictError(
      "Xcode couldn’t start the simulator. Check the Device tab before trying again."
    );
  }
  signal?.throwIfAborted();
  requireLocalWorkspace(workspaceId);
  requireOwnSimulator(workspaceId, id);
  publish(showDevice, { workspaceId }, { platform, id });
  return answer(device, created);
}
