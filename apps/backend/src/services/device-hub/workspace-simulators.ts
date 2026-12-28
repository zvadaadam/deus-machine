import { randomUUID } from "node:crypto";
import type { HubDevice, SimulatorOwner } from "@shared/types/device-hub";
import { getErrorMessage } from "@shared/lib/errors";
import { getWorkspaceRaw } from "../../db/queries";
import { getDatabase } from "../../lib/database";
import { AppError, ConflictError } from "../../lib/errors";
import { invalidate } from "../query-engine";
import { listDevices, simctl, simulatorId } from "./simctl";
import { pruneWorkspaceSimulators } from "./simulator-cleanup";

export function requireLocalWorkspace(workspaceId: string) {
  const workspace = getWorkspaceRaw(getDatabase(), workspaceId);
  // Restore keeps archived_at as history. Only state says whether it is open.
  if (workspace?.kind !== "worktree" || workspace.state !== "ready") {
    throw new ConflictError("Open a ready workspace on this Mac to use a simulator.");
  }
}

export function simulatorIdsFor(workspaceIds: string[]) {
  return getDatabase()
    .prepare<[string], { udid: string }>(
      `SELECT udid FROM workspace_simulators
       WHERE workspace_id IN (SELECT value FROM json_each(?))`
    )
    .all(JSON.stringify(workspaceIds))
    .map(({ udid }) => udid)
    .filter((id) => simulatorId.test(id));
}

// The name helps identify a device in Xcode. Only a recorded UDID grants
// ownership, even if a device is renamed or a second Deus database sees it.
const marker = / \(Deus [0-9a-f]{8}\)$/;
type OwnerRow = { udid: string; workspace_id: string | null; name: string | null };

function ownerFor(workspaceId: string, name: string, row?: OwnerRow): SimulatorOwner {
  if (row?.workspace_id === workspaceId) return { kind: "workspace" };
  if (row || marker.test(name)) return { kind: "other", name: row?.name ?? "Another workspace" };
  return { kind: "personal" };
}

const ownershipQuery = `SELECT s.udid, s.workspace_id, COALESCE(NULLIF(w.title, ''), w.slug) AS name
  FROM workspace_simulators s LEFT JOIN workspaces w ON w.id = s.workspace_id`;

function owners(workspaceId: string) {
  const records = getDatabase().prepare<[], OwnerRow>(ownershipQuery).all();
  const byId = new Map(records.map((row) => [row.udid.toUpperCase(), row]));
  return (id: string, name: string) => {
    const row = byId.get(id.toUpperCase());
    return row?.workspace_id === null ? null : ownerFor(workspaceId, name, row);
  };
}

function describe(device: HubDevice, owner: SimulatorOwner): HubDevice {
  return { ...device, name: device.name.replace(marker, ""), owner };
}

export function workspaceDevices(workspaceId: string, devices: HubDevice[]) {
  const owner = owners(workspaceId);
  return devices.flatMap((device) => {
    if (device.platform !== "ios") return device;
    const current = owner(device.id, device.name);
    return current ? describe(device, current) : [];
  });
}

export function requireSimulatorAccess(workspaceId: string, udid: string, name = "") {
  const record = getDatabase()
    .prepare<[string], OwnerRow>(ownershipQuery + " WHERE s.udid = ?")
    .get(udid);
  if (record?.workspace_id === null)
    throw new ConflictError("This simulator is pending deletion. Choose another device.");
  const owner = ownerFor(workspaceId, name, record);
  if (owner.kind === "other") {
    throw new ConflictError(
      "This simulator belongs to another workspace. Make a workspace copy to use this model."
    );
  }
  return owner;
}

export function simulatorForControl(workspaceId: string, device: HubDevice) {
  return describe(device, requireSimulatorAccess(workspaceId, device.id, device.name));
}

async function makeCopy(workspaceId: string, sourceId: string): Promise<HubDevice> {
  const devices = await listDevices().catch((error) => {
    throw new AppError(503, "Xcode couldn’t list iOS simulators.", getErrorMessage(error));
  });
  const source = devices.find((d) => d.udid.toUpperCase() === sourceId.toUpperCase());
  if (!source?.deviceTypeIdentifier || !source.runtimeIdentifier) {
    throw new ConflictError(
      "Xcode could not find this simulator’s model and iOS version. Choose another device."
    );
  }

  requireLocalWorkspace(workspaceId);
  const owner = owners(workspaceId);
  const existing = devices.find(
    (d) =>
      d.deviceTypeIdentifier === source.deviceTypeIdentifier &&
      d.runtimeIdentifier === source.runtimeIdentifier &&
      owner(d.udid, d.name)?.kind === "workspace"
  );
  const name = (existing ?? source).name.replace(marker, "");
  const device = {
    platform: "ios",
    name,
    version: source.runtime,
    owner: { kind: "workspace" },
  } as const;
  if (existing) return { ...device, id: existing.udid, booted: existing.state === "Booted" };

  // Create from the installed model and runtime. Cloning the source would
  // bring along its apps, signed-in accounts and other workspace data.
  const label = name + " (Deus " + randomUUID().slice(-8) + ")";
  let id: string;
  try {
    const { stdout } = await simctl(
      ["create", label, source.deviceTypeIdentifier, source.runtimeIdentifier],
      { timeout: 90_000 }
    );
    id = stdout.trim();
  } catch (error) {
    throw new AppError(
      503,
      "Xcode couldn’t create the workspace simulator.",
      getErrorMessage(error)
    );
  }
  if (!simulatorId.test(id) || devices.some((d) => d.udid.toUpperCase() === id.toUpperCase())) {
    throw new ConflictError("Xcode did not return a new simulator ID. Check the device list.");
  }
  // A workspace removed while Xcode was creating the simulator gives it
  // the same NULL owner as a removal after creation.
  const row = getDatabase()
    .prepare<[string, string], { workspace_id: string | null }>(
      `INSERT INTO workspace_simulators (udid, workspace_id)
       VALUES (?, (SELECT id FROM workspaces WHERE id = ?)) RETURNING workspace_id`
    )
    .get(id, workspaceId);
  if (row?.workspace_id) invalidate(["workspaceSimulators"]);
  else pruneWorkspaceSimulators();
  requireLocalWorkspace(workspaceId);
  return { ...device, id, booted: false };
}

// The backend owns the database exclusively. Two windows can still ask it
// for the same copy while Xcode is creating it.
const pending = new Map<string, { sourceId: string; result: Promise<HubDevice> }>();

export function createWorkspaceSimulator(workspaceId: string, sourceId: string) {
  const current = pending.get(workspaceId);
  if (current) {
    if (current.sourceId === sourceId) return current.result;
    throw new ConflictError("Wait for this workspace’s simulator to finish creating.");
  }
  const result = makeCopy(workspaceId, sourceId).finally(() => pending.delete(workspaceId));
  pending.set(workspaceId, { sourceId, result });
  return result;
}
