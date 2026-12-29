/**
 * What an agent is doing with the device in the Device tab.
 *
 * agent-device keeps the records: a claim says which session holds a device, and a log says what
 * the session did. Deus names a workspace's session after the workspace. Deus only reads them.
 */
import { createHash } from "node:crypto";
import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  watch,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { subscriptionKey } from "@deus/runtime-client";
import { z } from "zod";
import * as api from "@shared/api/device-controls";
import type { ScopeOf } from "@shared/api/stream";
import { DB_PATH, getDatabase } from "../lib/database";
import { holdingTurn, type TurnWatch } from "./agent/chat-turn";
import { publish } from "./streams";

type Device = ScopeOf<typeof api.deviceUse>;

/** An agent that sent nothing for this long is busy with something else. */
const quietMs = 45_000;
/** The end of a request is missing when agent-device was cut off. */
const longestRequestMs = 5 * 60_000;
/** For how long a touch is news. */
const touchMs = 3000;
/** How much of the log is read when a window starts to look. */
const tailBytes = 64 * 1024;

/** Where agent-device keeps this Deus's sessions. An agent's shell runs elsewhere: absolute. */
export const agentDeviceFolder = () =>
  path.resolve(
    process.env.AGENT_DEVICE_STATE_DIR ?? path.join(path.dirname(DB_PATH), "agent-device")
  );

const number = z.number().optional().catch(undefined);
const eventRecord = z.object({
  ts: z.coerce.date(),
  kind: z.string(),
  command: z.string().optional(),
  details: z
    .object({
      action: z.string().optional().catch(undefined),
      x: number,
      y: number,
      x1: number,
      y1: number,
      x2: number,
      y2: number,
    })
    .catch({}),
});
const claimRecord = z.object({
  session: z.string(),
  stateDir: z.string(),
  ownerPid: z.number(),
  createdAtMs: z.number(),
  // Set once the session has given the device up.
  abandonedAtMs: z.never().optional(),
});

const daemonRecord = z.object({ pid: z.number(), processStartTime: z.coerce.date() });
const recordingRecord = z.object({
  device: z.object({ id: z.string() }),
  lifecycle: z.string().optional(),
});

/** A record that is missing, or that this version does not know, counts as none. */
function attempt<T>(read: () => T) {
  try {
    return read();
  } catch {
    return null;
  }
}

const readJson = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));
const isRunning = (pid: number) => attempt(() => process.kill(pid, 0)) !== null;

type HoldTarget = Omit<Device, "workspaceId"> & { workspaceId?: string };

/** The hold of the workspace's session on the device. It can also hold another device. */
function claimOn({ workspaceId, platform, deviceId }: HoldTarget) {
  const folder =
    process.env.AGENT_DEVICE_CLAIMS_DIR || path.join(homedir(), ".agent-device", "device-claims");
  const families = platform === "ios" ? ["apple:ios", "apple:ipados"] : ["android:none"];
  for (const family of families) {
    const name = createHash("sha256").update(`local:${family}:${deviceId}`).digest("hex");
    const claim = attempt(() => claimRecord.parse(readJson(path.join(folder, `${name}.json`))));
    // Another Deus can have a workspace of this id, and a claim outlives a daemon that was cut off.
    if (
      claim &&
      (workspaceId === undefined ||
        (claim.session === workspaceId && claim.stateDir === agentDeviceFolder())) &&
      isRunning(claim.ownerPid)
    )
      return claim;
  }
}

/**
 * A session that began with a recording, as those of `recording_start` do, never claims its
 * device, even once it opens an app. Only the recording's own record names the device.
 */
function recordedOn({ workspaceId, deviceId }: HoldTarget, since: number) {
  const folder = agentDeviceFolder();
  const sessions = path.join(folder, "sessions");
  function matches(session: string) {
    const file = path.join(sessions, session, "screen-recording.resource.json");
    const recording = attempt(() => recordingRecord.parse(readJson(file)));
    return recording?.device.id === deviceId && recording.lifecycle !== "completed";
  }
  if (workspaceId !== undefined && !matches(workspaceId)) return false;
  const daemon = attempt(() => daemonRecord.parse(readJson(path.join(folder, "daemon.json"))));
  // Sessions end with the daemon that has them.
  if (!daemon || daemon.processStartTime.getTime() > since || !isRunning(daemon.pid)) return false;
  if (workspaceId !== undefined) return true;
  // The pane can attribute only this workspace's activity. Cleanup protects every
  // recording on the device, including a CLI session with a different name.
  const entries = attempt(() => readdirSync(sessions, { withFileTypes: true }));
  return !!entries?.some((entry) => entry.isDirectory() && matches(entry.name));
}

/** Any live claim protects a simulator, even one held outside this Deus. */
export function agentHoldsSimulator(deviceId: string) {
  const device = { platform: "ios", deviceId } as const;
  return !!claimOn(device) || recordedOn(device, Date.now());
}

/**
 * The chat whose agent did what the log tells last, at `lastAt`: undefined once its turn is over,
 * null when it cannot be told from the others at work here.
 */
function chatAtWork(workspaceId: string, lastAt: number) {
  const db = getDatabase();
  const atWork = db
    .prepare<[string], { id: string }>("SELECT id FROM sessions WHERE workspace_id = ?")
    .all(workspaceId)
    .map(({ id }) => id)
    .filter((id) => holdingTurn(id));
  if (!atWork.length) return undefined;
  // The newest parts are enough: a command from long before them is not the last one.
  const command = db
    .prepare<[string], { id: string; turnId: string | null }>(
      `SELECT p.session_id AS id, m.turn_id AS turnId
       FROM parts p JOIN messages m ON m.id = p.message_id JOIN sessions s ON s.id = p.session_id
       WHERE s.workspace_id = ? AND p.type = 'tool' AND p.data LIKE '%agent-device%'
         AND p.rowid > (SELECT MAX(rowid) FROM parts) - 5000
       ORDER BY p.rowid DESC LIMIT 1`
    )
    .get(workspaceId);
  if (command && holdingTurn(command.id)?.turnId === command.turnId) return command.id;
  // Its turn is over, or a script hides the command. Then a turn that ended since may have run it.
  const over = db
    .prepare<[string, number], unknown>(
      `SELECT 1 FROM turns t JOIN sessions s ON s.id = t.session_id
       WHERE s.workspace_id = ? AND t.ended_at >= ? LIMIT 1`
    )
    .get(workspaceId, lastAt);
  if (over) return undefined;
  return atWork.length > 1 ? null : atWork[0];
}

function startFollowing(device: Device) {
  const sessions = path.join(agentDeviceFolder(), "sessions");
  const log = path.join(device.workspaceId, "events.ndjson");
  let position: number | undefined;
  let lastAt = 0;
  let busyUntil = 0;
  let recordingSince: number | null = null;
  /** Since when a session that began with a recording is open. */
  let sessionSince: number | null = null;
  let opened = false;
  let touch: api.DeviceTouch | null = null;
  let touchedAt = 0;
  let use: api.DeviceUse | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  /** Whole lines only. One that is still being written is read the next time. */
  function newLines() {
    const file = attempt(() => openSync(path.join(sessions, log), "r"));
    if (file === null) return [];
    try {
      const { size } = fstatSync(file);
      position ??= Math.max(0, size - tailBytes);
      // agent-device puts a full log aside and starts another.
      if (size < position) position = 0;
      const bytes = Buffer.alloc(size - position);
      readSync(file, bytes, 0, bytes.length, position);
      const whole = bytes.lastIndexOf("\n") + 1;
      position += whole;
      return bytes.toString("utf8", 0, whole).split("\n");
    } finally {
      closeSync(file);
    }
  }

  function read() {
    for (const line of newLines()) {
      const event = attempt(() => eventRecord.parse(JSON.parse(line)));
      if (!event) continue;
      const at = event.ts.getTime();
      lastAt = at;
      if (event.kind === "request.started") busyUntil = at + longestRequestMs;
      if (event.kind === "request.finished") busyUntil = at + quietMs;
      if (event.kind !== "action.recorded") continue;
      const { action, x1, y1, x = x1, y = y1, x2, y2 } = event.details;
      if (event.command === "open") opened = true;
      if (event.command === "record") {
        recordingSince = action === "start" ? at : null;
        // Without an app, the session was only there to record.
        sessionSince = recordingSince ?? (opened ? sessionSince : null);
      }
      if (event.command === "close") {
        opened = false;
        sessionSince = recordingSince = null;
      }
      if (x === undefined || y === undefined) continue;
      touchedAt = at;
      touch = { id: String(at), x, y };
      if (x2 !== undefined && y2 !== undefined) touch.to = { x: x2, y: y2 };
    }
  }

  function current(): api.DeviceUse | null {
    const recorded = sessionSince !== null && recordedOn(device, sessionSince);
    const since = claimOn(device)?.createdAtMs ?? (recorded ? sessionSince : null);
    if (since === null) return null;
    // What is older than the hold was done to another device, or by a session that is gone.
    const recording = recordingSince && recordingSince >= since ? recordingSince : null;
    const now = Date.now();
    if (now >= busyUntil && !recording) return null;
    const sessionId = chatAtWork(device.workspaceId, lastAt);
    if (sessionId === undefined) return null;
    const isNews = touchedAt >= since && now - touchedAt < touchMs;
    return { sessionId, touch: isNews ? touch : null, recordingSince: recording };
  }

  function tell() {
    clearTimeout(timer);
    const next = current();
    const changed = JSON.stringify(next) !== JSON.stringify(use);
    use = next;
    // Whoever takes the device next did not make the last touch.
    if (!use) touch = null;
    if (changed) publish(api.deviceUse, device, use);
    // Nothing is written when an agent takes the device, turns to something else or is cut off.
    const left = busyUntil - Date.now();
    const again = use ? quietMs : 1000;
    if (use || left > 0) timer = setTimeout(tell, left > 0 ? Math.min(left, again) : again);
  }

  mkdirSync(sessions, { recursive: true, mode: 0o700 });
  const watcher = watch(sessions, { recursive: true }, (_kind, file) => {
    if (file && file !== log) return;
    read();
    tell();
  });
  watcher.on("error", (error) => console.warn("[DeviceUse] Stopped reading the log:", error));
  read();
  tell();

  return {
    windows: 0,
    now: current,
    tell,
    close() {
      clearTimeout(timer);
      watcher.close();
    },
  };
}

const followed = new Map<string, ReturnType<typeof startFollowing>>();

/** For as long as a window shows the device. */
export function followDeviceUse(device: Device): () => void {
  const key = subscriptionKey(device);
  const follow = followed.get(key) ?? startFollowing(device);
  followed.set(key, follow);
  follow.windows++;
  return () => {
    if (--follow.windows) return;
    followed.delete(key);
    follow.close();
  };
}

export const deviceUseNow = (device: Device) =>
  followed.get(subscriptionKey(device))?.now() ?? null;

/** An agent whose turn is over has let go of the device, whatever its session still holds. */
export const deviceUseWatch: TurnWatch = {
  released() {
    for (const follow of followed.values()) follow.tell();
  },
  asked() {},
};
