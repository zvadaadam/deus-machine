import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  _resetRelayLogForTest,
  flushRelayLog,
  getRecentRelayEvents,
  getRelayLogPath,
  recordRelayEvent,
} from "../../../src/services/relay-log";

let tempDir: string | null = null;

afterEach(async () => {
  await flushRelayLog();
  _resetRelayLogForTest(undefined);
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

describe("relay-log", () => {
  it("keeps tunnel events while client events fill their own ring, in arrival order", () => {
    _resetRelayLogForTest(null);
    recordRelayEvent({ event: "tunnel.open", state: "connecting" });
    for (let i = 0; i < 150; i++) recordRelayEvent({ event: `client.${i}`, state: "connected" });
    recordRelayEvent({ event: "tunnel.ping", state: "connected" });

    const events = getRecentRelayEvents().map(({ event }) => event);
    expect(events).toHaveLength(102);
    expect(events.slice(0, 2)).toEqual(["tunnel.open", "client.50"]);
    expect(events.slice(-2)).toEqual(["client.149", "tunnel.ping"]);
  });

  it("keeps a bounded ring buffer and appends NDJSON events to disk", async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "deus-relay-log-"));
    const logPath = path.join(tempDir, "logs", "relay.jsonl");
    _resetRelayLogForTest(logPath);

    expect(getRelayLogPath()).toBe(logPath);

    for (let i = 0; i < 105; i += 1) {
      recordRelayEvent({
        event: `ev.${i}`,
        state: "connecting",
        machineId: "0123456789abcdef",
        attempt: i,
      });
    }
    await flushRelayLog();

    const recent = getRecentRelayEvents();
    expect(recent).toHaveLength(100);
    expect(recent[0]?.event).toBe("ev.5");
    expect(recent.at(-1)?.event).toBe("ev.104");

    const lines = (await readFile(logPath, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(105);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      event: "ev.0",
      state: "connecting",
      machineId: "0123456789abcdef",
      attempt: 0,
    });
  });

  it("rotates relay.jsonl to relay.prev.jsonl once it exceeds 512 KiB", async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "deus-relay-rot-"));
    const logPath = path.join(tempDir, "logs", "relay.jsonl");
    const prevPath = path.join(tempDir, "logs", "relay.prev.jsonl");
    _resetRelayLogForTest(logPath);

    const longReason = "x".repeat(240);
    // Each event is ~340 bytes; ~1,650 events crosses 512 KiB.
    for (let i = 0; i < 1700; i += 1) {
      recordRelayEvent({
        event: "tunnel.close",
        state: "connecting",
        code: 1006,
        reason: longReason,
        attempt: i,
      });
      if (i % 150 === 0) await flushRelayLog();
    }
    await flushRelayLog();

    const currentLines = (await readFile(logPath, "utf8")).trim().split("\n");
    const prevLines = (await readFile(prevPath, "utf8")).trim().split("\n");
    expect(prevLines.length).toBeGreaterThan(1000);
    expect(currentLines.length).toBeGreaterThan(0);
    expect(currentLines.length).toBeLessThan(prevLines.length);
  });

  it("clips long error strings and stays ring-only when disk path is null", async () => {
    _resetRelayLogForTest(null);
    recordRelayEvent({
      event: "tunnel.error",
      state: "connecting",
      error: "a".repeat(500),
      bytes: 1_500_000,
      frameType: "data",
    });
    await flushRelayLog();

    const [entry] = getRecentRelayEvents();
    expect(entry?.error?.length).toBe(241);
    expect(entry?.error?.endsWith("…")).toBe(true);
    expect(entry?.bytes).toBe(1_500_000);
    expect(entry?.frameType).toBe("data");
  });
});
