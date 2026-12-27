// backend/src/services/relay-log.ts
// Local structured diagnostics for the relay tunnel: in-memory ring buffers
// plus a best-effort rotating NDJSON file beside the SQLite database
// (`<dataDir>/logs/relay.jsonl`). Only records allowlisted lifecycle metadata —
// never tokens, tickets, pairing codes, route keys, or chat payloads.

import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import path from "node:path";
import type { RelayState } from "@shared/types/devices";
import { canonicalDatabaseFile } from "../lib/database";

export interface RelayLogEvent {
  ts: string;
  event: string;
  state: RelayState;
  machineId?: string | null;
  mode?: "host-ping" | "relay-ping";
  attempt?: number;
  delayMs?: number;
  code?: number;
  reason?: string;
  silenceMs?: number;
  clients?: number;
  bytes?: number;
  port?: number;
  frameType?: string;
  error?: string;
}

const MAX_RING_EVENTS = 100;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_STRING_LENGTH = 240;
const MAX_PENDING_WRITES = 200;

// Client churn must not evict tunnel history, so each kind has its own ring.
// `order` is arrival order across both: a clock can repeat or step back.
type RecentEvent = { entry: RelayLogEvent; order: number };
const tunnelEvents: RecentEvent[] = [];
const clientEvents: RecentEvent[] = [];
let order = 0;
let pathOverride: string | null | undefined = undefined;
let ensuredDir: string | null = null;
let currentBytes: number | null = null;
let pendingWrites = 0;
let writeChain: Promise<void> = Promise.resolve();

function clip(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > MAX_STRING_LENGTH ? `${trimmed.slice(0, MAX_STRING_LENGTH)}…` : trimmed;
}

/** Path to the rotating local relay log, or null when running on an in-memory database. */
export function getRelayLogPath(): string | null {
  if (pathOverride !== undefined) return pathOverride;
  try {
    const dbFile = canonicalDatabaseFile();
    if (!dbFile || dbFile === ":memory:") return null;
    return path.join(path.dirname(dbFile), "logs", "relay.jsonl");
  } catch {
    return null;
  }
}

async function appendLineToDisk(filePath: string, line: string): Promise<void> {
  const dir = path.dirname(filePath);
  if (ensuredDir !== dir) {
    await mkdir(dir, { recursive: true });
    ensuredDir = dir;
  }
  if (currentBytes === null) {
    try {
      currentBytes = (await stat(filePath)).size;
    } catch {
      currentBytes = 0;
    }
  }
  const lineBytes = Buffer.byteLength(line, "utf8");
  if (currentBytes + lineBytes > MAX_FILE_BYTES && currentBytes > 0) {
    const rotated = path.join(dir, "relay.prev.jsonl");
    // Let a rename failure propagate to the outer catch so we skip appending and retry rotation.
    await rename(filePath, rotated);
    currentBytes = 0;
  }
  await appendFile(filePath, line, "utf8");
  currentBytes += lineBytes;
}

/** Record one allowlisted relay lifecycle transition to the ring buffer and local NDJSON log. */
export function recordRelayEvent(input: Omit<RelayLogEvent, "ts">): void {
  const entry: RelayLogEvent = {
    ts: new Date().toISOString(),
    event: input.event,
    state: input.state,
    ...(input.machineId !== undefined ? { machineId: input.machineId } : {}),
    ...(input.mode !== undefined ? { mode: input.mode } : {}),
    ...(input.attempt !== undefined ? { attempt: input.attempt } : {}),
    ...(input.delayMs !== undefined ? { delayMs: input.delayMs } : {}),
    ...(input.code !== undefined ? { code: input.code } : {}),
    ...(clip(input.reason) !== undefined ? { reason: clip(input.reason) } : {}),
    ...(input.silenceMs !== undefined ? { silenceMs: input.silenceMs } : {}),
    ...(input.clients !== undefined ? { clients: input.clients } : {}),
    ...(input.bytes !== undefined ? { bytes: input.bytes } : {}),
    ...(input.port !== undefined ? { port: input.port } : {}),
    ...(clip(input.frameType) !== undefined ? { frameType: clip(input.frameType) } : {}),
    ...(clip(input.error) !== undefined ? { error: clip(input.error) } : {}),
  };

  const ring = entry.event.startsWith("client.") ? clientEvents : tunnelEvents;
  ring.push({ entry, order: order++ });
  if (ring.length > MAX_RING_EVENTS) ring.shift();

  const filePath = getRelayLogPath();
  if (!filePath || pendingWrites >= MAX_PENDING_WRITES) return;

  const line = `${JSON.stringify(entry)}\n`;
  pendingWrites += 1;
  writeChain = writeChain
    .then(() => appendLineToDisk(filePath, line))
    .catch(() => {
      // Never disrupt the relay or crash the backend on disk logging failures.
      currentBytes = null;
      ensuredDir = null;
    })
    .finally(() => {
      pendingWrites -= 1;
    });
}

/** Copy of the most recent relay lifecycle transitions (oldest to newest). */
export function getRecentRelayEvents(): RelayLogEvent[] {
  return [...tunnelEvents, ...clientEvents]
    .sort((a, b) => a.order - b.order)
    .map(({ entry }) => entry);
}

/** Wait for pending disk appends (for shutdown or tests). */
export function flushRelayLog(): Promise<void> {
  return writeChain;
}

/** Test helper: clear ring state and optionally override the disk target path. */
export function _resetRelayLogForTest(overridePath?: string | null): void {
  tunnelEvents.length = 0;
  clientEvents.length = 0;
  order = 0;
  pathOverride = overridePath;
  ensuredDir = null;
  currentBytes = null;
}
