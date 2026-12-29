import { isDeepStrictEqual } from "node:util";
import { ACTIVE_TURN_STATUSES } from "@shared/enums";
import { getDatabase } from "../../lib/database";
import { ConflictError } from "../../lib/errors";
import { holdingTurn } from "../agent/chat-turn";
import { agentHoldsSimulator } from "../device-use";
import { invalidate } from "../query-engine";
import {
  deviceSets,
  shutDownSimulator,
  simctl,
  simulatorId,
  simulatorFolders,
  simulatorBytes,
} from "./simctl";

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

export function actionPending(udid: string) {
  return transitions.has(udid.toUpperCase());
}

export function workingWorkspaces() {
  const chats = getDatabase()
    .prepare<
      [],
      { id: string; status: string; workspace_id: string }
    >("SELECT id, status, workspace_id FROM sessions WHERE workspace_id IN (SELECT workspace_id FROM workspace_simulators)")
    .all();
  return new Set(
    chats
      .filter(({ id, status }) => holdingTurn(id) || ACTIVE_TURN_STATUSES.includes(status))
      .map((row) => row.workspace_id)
  );
}

function copies() {
  return getDatabase()
    .prepare<[], Copy>("SELECT udid, workspace_id FROM workspace_simulators ORDER BY udid")
    .all();
}

export function workspaceSimulators() {
  const rows = copies();
  return {
    udids: rows.map((row) => row.udid),
    pending: rows.filter((row) => row.workspace_id === null).length,
    deleting: deleting.size > 0,
  };
}

// A partial or empty Xcode inventory cannot prove a device was deleted.
// Compare only the IDs we had before the read, so a concurrent create is safe.
async function forgetMissing(udids: string[]) {
  const folders = await simulatorFolders();
  if (!folders) return udids;
  const missing = udids.filter((id) => !folders.has(id.toUpperCase()));
  if (missing.length) {
    getDatabase()
      .prepare("DELETE FROM workspace_simulators WHERE udid IN (SELECT value FROM json_each(?))")
      .run(JSON.stringify(missing));
    invalidate(["workspaceSimulators"]);
  }
  return udids.filter((id) => folders.has(id.toUpperCase()));
}

export async function workspaceSimulatorBytes() {
  const { udids } = workspaceSimulators();
  if (!udids.length) return 0;
  return simulatorBytes(await forgetMissing(udids));
}

export async function simulatorStates() {
  const sets = await deviceSets();
  return new Map(
    sets.flatMap(([, rows]) => rows.map((d) => [d.udid.toUpperCase(), d.state] as const))
  );
}

// A NULL owner is the durable deletion queue, including after a crash.
async function prune(all: string[], pending: string[], observe?: typeof simulatorStates) {
  await Promise.allSettled(pending.map((id) => transitions.get(id.toUpperCase())));
  const present = new Set(await forgetMissing(all));
  const udids = pending.filter((id) => present.has(id));
  if (!udids.length && (!observe || !present.size)) return;
  const states = await (observe ?? simulatorStates)();
  const removed: string[] = [];
  for (const udid of udids) {
    const state = states.get(udid.toUpperCase());
    if (!state || agentHoldsSimulator(udid)) continue;
    if (state !== "Shutdown") {
      await shutDownSimulator(udid).catch(() => {});
      if (agentHoldsSimulator(udid)) continue;
    }
    try {
      await simctl(["delete", udid], { timeout: 90_000 });
    } catch (error) {
      console.warn("[Device] Could not delete simulator", udid, error);
      continue;
    }
    removed.push(udid);
  }
  getDatabase()
    .prepare(
      "DELETE FROM workspace_simulators WHERE workspace_id IS NULL AND udid IN (SELECT value FROM json_each(?))"
    )
    .run(JSON.stringify(removed));
}

export function pruneWorkspaceSimulators(observe?: typeof simulatorStates) {
  const rows = copies().filter((row) => simulatorId.test(row.udid));
  if (!rows.length) return;
  const pending = rows
    .filter((row) => row.workspace_id === null && !deleting.has(row.udid))
    .map((row) => row.udid);
  for (const id of pending) deleting.add(id);
  if (pending.length) invalidate(["workspaceSimulators"]);
  return prune(
    rows.map((row) => row.udid),
    pending,
    observe
  )
    .catch((error) => console.warn("[Device] Could not clean up simulators", error))
    .finally(() => {
      for (const id of pending) deleting.delete(id);
      if (pending.length) invalidate(["workspaceSimulators"]);
    });
}

export function deleteWorkspaceSimulators(confirmed: string[], viewed: Set<string>) {
  const db = getDatabase();
  const rows = copies();
  const udids = rows.map((row) => row.udid);
  if (!isDeepStrictEqual(confirmed, udids))
    throw new ConflictError("The list of simulators changed. Review it and confirm again.");
  const busy = workingWorkspaces();
  if (
    rows.some(
      ({ udid, workspace_id }) =>
        viewed.has(udid.toUpperCase()) ||
        actionPending(udid) ||
        (workspace_id && busy.has(workspace_id)) ||
        agentHoldsSimulator(udid)
    )
  ) {
    throw new ConflictError(
      "Nothing was deleted. Close Device tabs showing Deus simulators and wait for device actions, agent sessions and chats in their workspaces to finish."
    );
  }
  // No await between checking leases and revoking access. The window's IDs
  // are only a confirmation. Xcode's targets always come from this database.
  db.prepare("UPDATE workspace_simulators SET workspace_id = NULL").run();
  pruneWorkspaceSimulators();
}
