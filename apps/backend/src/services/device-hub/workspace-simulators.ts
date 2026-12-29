import { randomUUID } from "node:crypto";
import type { api, ParsedInputOf } from "@shared/api";
import { BACKEND_SHUTDOWN_TIMEOUT_MS } from "@shared/runtime";
import type { HubDevice, SimulatorOwner } from "@shared/types/device-hub";
import { getErrorMessage } from "@shared/lib/errors";
import { getWorkspaceRaw } from "../../db/queries";
import { getDatabase } from "../../lib/database";
import { AppError, ConflictError, ValidationError } from "../../lib/errors";
import { invalidate } from "../query-engine";
import { simctl, simulatorId, simulatorInventory } from "./simctl";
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
       WHERE workspace_id IN (SELECT value FROM json_each(?)) ORDER BY rowid DESC`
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

export function ownedSimulators() {
  return getDatabase()
    .prepare<[], { udid: string; workspace_id: string; name: string }>(
      ownershipQuery + " WHERE s.workspace_id IS NOT NULL"
    )
    .all()
    .filter((row) => simulatorId.test(row.udid))
    .map((row) => ({ ...row, udid: row.udid.toUpperCase() }));
}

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
  if (!simulatorId.test(udid))
    throw new ValidationError("That simulator ID is invalid. Choose another device.");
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

export function requireOwnSimulator(workspaceId: string, udid: string) {
  if (requireSimulatorAccess(workspaceId, udid).kind !== "workspace")
    throw new ConflictError("Choose this workspace’s own simulator.");
  return udid.toUpperCase();
}

export function simulatorForControl(workspaceId: string, device: HubDevice) {
  return describe(device, requireSimulatorAccess(workspaceId, device.id, device.name));
}

type Create = ParsedInputOf<typeof api.createWorkspaceSimulator>;
type Copy = { device: HubDevice; created: boolean };

export function readSimulators() {
  return simulatorInventory().catch((error) => {
    throw new AppError(503, "Xcode couldn’t list iOS simulators.", getErrorMessage(error));
  });
}

function sourceFor(input: Create, { devices, groups }: Awaited<ReturnType<typeof readSimulators>>) {
  // Both paths take the arguments to Xcode from this inventory, never from a caller.
  if ("sourceId" in input) {
    const source = devices.find((d) => d.udid.toUpperCase() === input.sourceId.toUpperCase());
    if (source?.deviceTypeIdentifier)
      return {
        name: source.name,
        deviceType: source.deviceTypeIdentifier,
        runtime: source.runtimeIdentifier,
        version: source.runtime,
      };
  } else {
    for (const { version, models } of groups) {
      const model = models.find(
        (m) => m.deviceType === input.model.deviceType && m.runtime === input.model.runtime
      );
      if (model) return { ...model, version };
    }
  }
  throw new ConflictError(
    "Xcode could not find this simulator’s model and iOS version. Choose another device."
  );
}

async function makeCopy(input: Create): Promise<Copy> {
  const { workspaceId } = input;
  const inventory = await readSimulators();
  const { devices } = inventory;
  const { name: labelName, deviceType, runtime, version } = sourceFor(input, inventory);
  requireLocalWorkspace(workspaceId);
  const own = new Set(simulatorIdsFor([workspaceId]));
  const existing = devices.find(
    (d) =>
      d.deviceTypeIdentifier === deviceType && d.runtimeIdentifier === runtime && own.has(d.udid)
  );
  const name = (existing?.name ?? labelName).replace(marker, "");
  const device = {
    platform: "ios",
    name,
    version,
    owner: { kind: "workspace" },
  } as const;
  if (existing)
    return {
      device: { ...device, id: existing.udid, booted: existing.state === "Booted" },
      created: false,
    };

  requireNotQuitting();
  // Create from the installed model and runtime. Cloning the source would
  // bring along its apps, signed-in accounts and other workspace data.
  const label = name + " (Deus " + randomUUID().slice(-8) + ")";
  let id: string;
  try {
    const { stdout } = await simctl(["create", label, deviceType, runtime], { timeout: 90_000 });
    id = stdout.trim().toUpperCase();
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
  return { device: { ...device, id, booted: false }, created: true };
}

// The backend owns the database exclusively. Two windows can still ask it
// for the same copy while Xcode is creating it.
const pending = new Map<string, { key: string; result: Promise<Copy> }>();
let quitting = false;

/** Leave time for the server to flush its log and close SQLite before the parent stops it. */
export function finishSimulatorCreations() {
  quitting = true;
  if (!pending.size) return;
  return new Promise<void>((done) => {
    const timer = setTimeout(done, BACKEND_SHUTDOWN_TIMEOUT_MS - 2_000);
    void Promise.allSettled([...pending.values()].map(({ result }) => result)).then(() => {
      clearTimeout(timer);
      done();
    });
  });
}

function requireNotQuitting() {
  if (quitting) throw new ConflictError("Deus is quitting. Try again after it restarts.");
}

export function createWorkspaceSimulator(input: Create) {
  requireNotQuitting();
  const { workspaceId } = input;
  requireLocalWorkspace(workspaceId);
  const key = "sourceId" in input ? input.sourceId.toUpperCase() : JSON.stringify(input.model);
  const current = pending.get(workspaceId);
  if (current) {
    if (current.key === key) return current.result;
    throw new ConflictError("Wait for this workspace’s simulator to finish creating.");
  }
  const result = makeCopy(input).finally(() => pending.delete(workspaceId));
  pending.set(workspaceId, { key, result });
  return result;
}
