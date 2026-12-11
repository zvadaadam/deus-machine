import { describe, expect, it } from "vitest";
import {
  machineLastSeenIso,
  partitionRemoteMachines,
  type PartitionableMachine,
} from "@/shared/lib/remoteMachines";

function machine(
  overrides: Partial<PartitionableMachine> & { id: string; name: string }
): PartitionableMachine {
  return {
    created_at: "2026-10-01T00:00:00Z",
    last_seen_at: null,
    online: null,
    status: null,
    ...overrides,
  };
}

describe("partitionRemoteMachines", () => {
  it("handles an empty list", () => {
    expect(partitionRemoteMachines([])).toEqual({
      online: [],
      unknown: [],
      offline: [],
      inline: [],
      collapsedOffline: [],
    });
  });

  it("sorts online machines first and most-recent-first with 0 offline machines", () => {
    const older = machine({
      id: "m-old",
      name: "Older Mac",
      online: true,
      last_seen_at: "2026-11-20T10:00:00Z",
    });
    const newer = machine({
      id: "m-new",
      name: "Newer Mac",
      online: true,
      last_seen_at: "2026-12-01T10:00:00Z",
    });

    const result = partitionRemoteMachines([older, newer]);
    expect(result.online.map((m) => m.id)).toEqual(["m-new", "m-old"]);
    expect(result.inline.map((m) => m.id)).toEqual(["m-new", "m-old"]);
    expect(result.offline).toEqual([]);
    expect(result.collapsedOffline).toEqual([]);
  });

  it("keeps a single offline machine inline directly below online machines (no collapse)", () => {
    const online = machine({
      id: "m-on",
      name: "Studio Mac",
      online: true,
      last_seen_at: "2026-12-01T09:00:00Z",
    });
    const offline = machine({
      id: "m-off",
      name: "Travel Air",
      online: false,
      last_seen_at: "2026-11-15T09:00:00Z",
    });

    const result = partitionRemoteMachines([offline, online]);
    expect(result.online.map((m) => m.id)).toEqual(["m-on"]);
    expect(result.offline.map((m) => m.id)).toEqual(["m-off"]);
    expect(result.inline.map((m) => m.id)).toEqual(["m-on", "m-off"]);
    expect(result.collapsedOffline).toEqual([]);
  });

  it("collapses 2+ offline machines sorted most-recent-first while keeping online machines inline", () => {
    const online = machine({
      id: "m-on",
      name: "Studio Mac",
      online: true,
      last_seen_at: "2026-12-01T12:00:00Z",
    });
    const offOldest = machine({
      id: "m-off-oldest",
      name: "Old Intel",
      online: false,
      last_seen_at: "2026-10-10T00:00:00Z",
    });
    const offNeverSeen = machine({
      id: "m-off-never",
      name: "Never Seen",
      online: false,
      created_at: "2026-11-01T00:00:00Z",
      last_seen_at: null,
    });
    const offRecent = machine({
      id: "m-off-recent",
      name: "MacBook Pro",
      online: false,
      last_seen_at: "2026-11-28T18:00:00Z",
    });
    const offDisconnected = machine({
      id: "m-off-live",
      name: "Just Closed Lid",
      online: false,
      last_seen_at: "2026-11-20T00:00:00Z",
      status: { disconnectedAt: Date.parse("2026-12-01T11:30:00Z") },
    });

    const result = partitionRemoteMachines([
      offOldest,
      offNeverSeen,
      online,
      offRecent,
      offDisconnected,
    ]);

    expect(result.inline.map((m) => m.id)).toEqual(["m-on"]);
    expect(result.collapsedOffline.map((m) => m.id)).toEqual([
      "m-off-live",
      "m-off-recent",
      "m-off-oldest",
      "m-off-never",
    ]);
  });

  it("handles 0 online and 2+ offline machines with an empty inline list", () => {
    const a = machine({
      id: "m-a",
      name: "Mac A",
      online: false,
      last_seen_at: "2026-11-10T00:00:00Z",
    });
    const b = machine({
      id: "m-b",
      name: "Mac B",
      online: false,
      last_seen_at: "2026-11-25T00:00:00Z",
    });

    const result = partitionRemoteMachines([a, b]);
    expect(result.inline).toEqual([]);
    expect(result.collapsedOffline.map((m) => m.id)).toEqual(["m-b", "m-a"]);
  });

  it("keeps unknown-status machines inline after confirmed online machines", () => {
    const pending = machine({ id: "m-pending", name: "Checking Mac", online: null });
    const online = machine({ id: "m-on", name: "Online Mac", online: true });
    const off1 = machine({ id: "m-off1", name: "Off 1", online: false });
    const off2 = machine({ id: "m-off2", name: "Off 2", online: false });

    const result = partitionRemoteMachines([off1, pending, off2, online]);
    expect(result.inline.map((m) => m.id)).toEqual(["m-on", "m-pending"]);
    expect(result.collapsedOffline.map((m) => m.id)).toEqual(["m-off1", "m-off2"]);
  });

  it("excludes the connected server id before evaluating the offline collapse threshold", () => {
    const current = machine({ id: "m-cur", name: "Current Mac", online: true });
    const off1 = machine({
      id: "m-off1",
      name: "Other Offline",
      online: false,
      last_seen_at: "2026-11-20T00:00:00Z",
    });
    const off2 = machine({
      id: "m-off2",
      name: "Second Offline",
      online: false,
      last_seen_at: "2026-11-25T00:00:00Z",
    });

    const excludingCurrent = partitionRemoteMachines([current, off1, off2], {
      excludeId: "m-cur",
    });
    expect(excludingCurrent.inline).toEqual([]);
    expect(excludingCurrent.collapsedOffline.map((m) => m.id)).toEqual(["m-off2", "m-off1"]);

    const excludingOneOffline = partitionRemoteMachines([current, off1, off2], {
      excludeId: "m-off1",
    });
    expect(excludingOneOffline.inline.map((m) => m.id)).toEqual(["m-cur", "m-off2"]);
    expect(excludingOneOffline.collapsedOffline).toEqual([]);
  });
});

describe("machineLastSeenIso", () => {
  it("parses SQLite UTC strings without Z, ISO strings with offsets, and prefers newer disconnectedAt", () => {
    expect(machineLastSeenIso({ last_seen_at: "2026-11-17 12:30:00", status: null })).toBe(
      "2026-11-17T12:30:00.000Z"
    );

    expect(machineLastSeenIso({ last_seen_at: "2026-11-17T14:30:00+02:00", status: null })).toBe(
      "2026-11-17T12:30:00.000Z"
    );

    const disconnectedAt = Date.parse("2026-12-01T15:00:00Z");
    expect(
      machineLastSeenIso({
        last_seen_at: "2026-11-17T12:30:00Z",
        status: { disconnectedAt },
      })
    ).toBe("2026-12-01T15:00:00.000Z");

    expect(machineLastSeenIso({ last_seen_at: null, status: null })).toBeNull();
    expect(machineLastSeenIso({ last_seen_at: "not-a-date", status: null })).toBeNull();
  });
});
