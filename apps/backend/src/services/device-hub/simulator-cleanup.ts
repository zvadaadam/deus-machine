import { isDeepStrictEqual } from "node:util";
import { ACTIVE_TURN_STATUSES } from "@shared/enums";
import { getDatabase } from "../../lib/database";
import { ConflictError } from "../../lib/errors";
import { holdingTurn } from "../agent/chat-turn";
import { invalidate } from "../query-engine";
import { deviceSets, shutDownSimulator, simctl, simulatorId } from "./simctl";

type Copy = { udid: string; workspace_id: string | null };
const deleting = new Set<string>();

// A Start can outlive its tab. Archive must shut down after it finishes,
// and a Start after Restore must wait for that shutdown.
const transitions = new Map<string, Promise<unknown>>();

export function pendingSimulatorActions() {
  return transitions.size ? Promise.allSettled(transitions.values()) : null;
}

export async function runSimulatorAction<T>(udid: string, run: () => Promise<T>) {
  const key = udid.toUpperCase();
  const previous = transitions.get(key);
  const action = previous ? previous.then(run, run) : run();
  transitions.set(key, action);
  try {
    return await action;
  } finally {
    if (transitions.get(key) === action) transitions.delete(key);
  }
}

export function workspaceSimulators() {
  const rows = getDatabase()
    .prepare<[], Copy>("SELECT udid, workspace_id FROM workspace_simulators ORDER BY udid")
    .all();
  return {
    udids: rows.map((row) => row.udid),
    pending: rows.filter((row) => row.workspace_id === null).length,
    deleting: deleting.size > 0,
  };
}

// A NULL owner is the durable deletion queue, including after a crash. Only a
// successful delete or absence from the full device set releases the record.
async function removeCopies(udids: string[]) {
  await Promise.allSettled(udids.map((id) => transitions.get(id.toUpperCase())));
  const devices = new Map(
    (await deviceSets()).flatMap(([, rows]) => rows.map((d) => [d.udid.toUpperCase(), d] as const))
  );
  const removed: string[] = [];
  for (const udid of udids) {
    const device = devices.get(udid.toUpperCase());
    if (device) {
      if (device.state !== "Shutdown") await shutDownSimulator(udid).catch(() => {});
      try {
        await simctl(["delete", udid], { timeout: 90_000 });
      } catch (error) {
        console.warn("[Device] Could not delete simulator", udid, error);
        continue;
      }
    }
    removed.push(udid);
  }
  getDatabase()
    .prepare(
      "DELETE FROM workspace_simulators WHERE workspace_id IS NULL AND udid IN (SELECT value FROM json_each(?))"
    )
    .run(JSON.stringify(removed));
}

export function pruneWorkspaceSimulators() {
  const udids = getDatabase()
    .prepare<[], { udid: string }>(
      "SELECT udid FROM workspace_simulators WHERE workspace_id IS NULL"
    )
    .all()
    .map((row) => row.udid)
    .filter((id) => simulatorId.test(id) && !deleting.has(id));
  if (!udids.length) return;
  for (const id of udids) deleting.add(id);
  invalidate(["workspaceSimulators"]);
  void removeCopies(udids)
    .catch((error) => console.warn("[Device] Could not clean up simulators", error))
    .finally(() => {
      for (const id of udids) deleting.delete(id);
      invalidate(["workspaceSimulators"]);
    });
}

export function deleteWorkspaceSimulators(confirmed: string[], viewed: Set<string>) {
  const db = getDatabase();
  const { udids } = workspaceSimulators();
  if (!isDeepStrictEqual(confirmed, udids))
    throw new ConflictError("The list of simulators changed. Review it and confirm again.");
  const chats = db
    .prepare<
      [],
      { id: string; status: string }
    >("SELECT id, status FROM sessions WHERE workspace_id IN (SELECT workspace_id FROM workspace_simulators)")
    .all();
  if (
    udids.some((id) => viewed.has(id.toUpperCase()) || transitions.has(id.toUpperCase())) ||
    chats.some(({ id, status }) => holdingTurn(id) || ACTIVE_TURN_STATUSES.includes(status))
  ) {
    throw new ConflictError(
      "Nothing was deleted. Close Device tabs showing Deus simulators and wait for device actions and chats in their workspaces to finish."
    );
  }
  // No await between checking leases and revoking access. The window's IDs
  // are only a confirmation. Xcode's targets always come from this database.
  db.prepare("UPDATE workspace_simulators SET workspace_id = NULL").run();
  pruneWorkspaceSimulators();
}
