/**
 * Shared partitioning and recency sorting for account-tied remote computers.
 *
 * Used by both the Place Switcher (`SidebarHeader`) and `HomeView` so online
 * ordering and the 2+ offline collapse threshold never drift apart.
 */

export interface PartitionableMachine {
  id: string;
  name: string;
  created_at: string;
  last_seen_at: string | null;
  online: boolean | null;
  status?: { disconnectedAt: number | null } | null;
}

export interface PartitionedMachines<T extends PartitionableMachine> {
  /** Confirmed online computers (`online === true`), sorted most-recent-first. */
  online: T[];
  /** Computers whose live relay status is still pending/unknown (`online === null`), sorted most-recent-first. */
  unknown: T[];
  /** Confirmed offline computers (`online === false`), sorted most-recent-first. */
  offline: T[];
  /**
   * Computers rendered directly inline: online first, then unknown status,
   * followed by a lone offline computer when `offline.length === 1`.
   */
  inline: T[];
  /**
   * Offline computers collapsed behind a disclosure row (`offline` when 2+, else empty).
   */
  collapsedOffline: T[];
}

const OFFLINE_COLLAPSE_THRESHOLD = 2;

function parseTimestampMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  // SQLite UTC timestamps omit a trailing zone designator.
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed);
  const parsed = Date.parse(hasZone ? trimmed : `${trimmed}Z`);
  return Number.isFinite(parsed) ? parsed : null;
}

function lastSeenMs(machine: Pick<PartitionableMachine, "last_seen_at" | "status">): number | null {
  const seen = parseTimestampMs(machine.last_seen_at);
  const disconnected =
    typeof machine.status?.disconnectedAt === "number" &&
    Number.isFinite(machine.status.disconnectedAt)
      ? machine.status.disconnectedAt
      : null;
  if (seen !== null && disconnected !== null) return Math.max(seen, disconnected);
  return seen ?? disconnected;
}

/**
 * Most recent activity timestamp for a computer as a UTC ISO string, preferring
 * the newer of `last_seen_at` and the relay's live `disconnectedAt`.
 */
export function machineLastSeenIso(
  machine: Pick<PartitionableMachine, "last_seen_at" | "status">
): string | null {
  const ms = lastSeenMs(machine);
  return ms !== null ? new Date(ms).toISOString() : null;
}

function compareMostRecentFirst(a: PartitionableMachine, b: PartitionableMachine): number {
  const seenA = lastSeenMs(a);
  const seenB = lastSeenMs(b);
  if (seenA !== seenB) {
    if (seenA === null) return 1;
    if (seenB === null) return -1;
    return seenB - seenA;
  }

  const createdA = parseTimestampMs(a.created_at);
  const createdB = parseTimestampMs(b.created_at);
  if (createdA !== createdB) {
    if (createdA === null) return 1;
    if (createdB === null) return -1;
    return createdB - createdA;
  }

  return a.name.localeCompare(b.name);
}

/**
 * Partition remote computers into online, unknown, and offline groups sorted
 * most-recent-first, applying the shared smart offline disclosure threshold
 * (0 = none, 1 = inline, 2+ = collapsed).
 */
export function partitionRemoteMachines<T extends PartitionableMachine>(
  machines: readonly T[],
  options?: { excludeId?: string | null }
): PartitionedMachines<T> {
  const excludeId = options?.excludeId ?? null;
  const online: T[] = [];
  const unknown: T[] = [];
  const offline: T[] = [];

  for (const machine of machines) {
    if (excludeId && machine.id === excludeId) continue;
    if (machine.online === true) online.push(machine);
    else if (machine.online === false) offline.push(machine);
    else unknown.push(machine);
  }

  online.sort(compareMostRecentFirst);
  unknown.sort(compareMostRecentFirst);
  offline.sort(compareMostRecentFirst);

  const collapseOffline = offline.length >= OFFLINE_COLLAPSE_THRESHOLD;
  return {
    online,
    unknown,
    offline,
    inline: collapseOffline ? [...online, ...unknown] : [...online, ...unknown, ...offline],
    collapsedOffline: collapseOffline ? offline : [],
  };
}
