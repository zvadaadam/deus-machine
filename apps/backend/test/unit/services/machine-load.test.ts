// Drive the reader with CPU counters, macOS pressure levels and filesystem sizes.
// Moving time alone must never ask the OS for another sample.
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const os = vi.hoisted(() => ({
  platform: vi.fn(() => "darwin"),
  homedir: () => "/home",
  cpus: vi.fn(),
  loadavg: vi.fn(),
  statfs: vi.fn(),
  sysctl: vi.fn(),
}));
vi.mock("node:os", () => os);
vi.mock("node:fs/promises", () => ({ statfs: os.statfs }));
vi.mock("node:child_process", () => ({
  execFile: Object.assign(vi.fn(), { [promisify.custom]: os.sysctl }),
}));
vi.mock("node:timers/promises", () => ({
  setImmediate: () => new Promise((resolve) => setImmediate(resolve)),
  setTimeout: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
}));

let reader: typeof import("../../../src/services/machine-load");
let idle: number;
let user: number;
function counters(load: number, idlePercent: number) {
  os.loadavg.mockReturnValue([load]);
  os.cpus.mockImplementation(() => {
    idle += idlePercent;
    user += 100 - idlePercent;
    return Array(2).fill({ times: { idle, user, sys: 0, irq: 0, nice: 0 } });
  });
}
function space(free: number, total = 500) {
  os.statfs.mockResolvedValue({ blocks: total, bsize: 1024 ** 3, bavail: free });
}
async function next() {
  await vi.advanceTimersByTimeAsync(5000);
  const sample = reader.readMachineLoad();
  await vi.advanceTimersByTimeAsync(250);
  return sample;
}
beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  vi.clearAllMocks();
  reader = await import("../../../src/services/machine-load");
  idle = user = 0;
  counters(1, 50);
  os.sysctl.mockResolvedValue({ stdout: "1\n" });
  space(100);
});
afterEach(() => vi.useRealTimers());

it("counts a sustained queue only while CPUs are busy, with separate exit thresholds", async () => {
  for (const [load, idle, grade] of [
    [6, 10, "none"],
    [3, 9, "elevated"],
    [6, 18, "elevated"],
    [6, 9, "severe"],
    [3, 24, "severe"],
    [2, 24, "elevated"],
    [6, 25, "none"],
    [3, 0, "elevated"],
    [1, 0, "none"],
  ] as const) {
    counters(load, idle);
    expect((await next()).cpu).toEqual({ grade, perCore: load / 2, idle: idle / 100 });
  }
});

it("follows the pressure level supplied by macOS", async () => {
  for (const [level, grade] of [
    [2, "elevated"],
    [4, "severe"],
    [1, "none"],
  ] as const) {
    os.sysctl.mockResolvedValue({ stdout: String(level) });
    expect((await next()).memory).toEqual({ level, grade });
  }
  os.sysctl.mockResolvedValue({ stdout: "3" });
  expect((await next()).memory).toBeUndefined();
});

it("uses the smaller of the disk floor and the percentage, with room to recover", async () => {
  for (const [total, free, grade] of [
    [500, 20, "none"],
    [500, 19, "elevated"],
    [500, 4, "severe"],
    [500, 6, "severe"],
    [500, 7, "elevated"],
    [500, 24, "elevated"],
    [500, 25, "none"],
    [40, 6, "none"],
    [40, 2, "elevated"],
    [40, 1, "severe"],
    [40, 3, "elevated"],
  ] as const) {
    space(free, total);
    expect((await next()).disk?.grade).toBe(grade);
  }
});

it("shares one read, returns immediately for turns and drops stale information after a gap", async () => {
  const reading = reader.readMachineLoad();
  expect(reader.loadForTurn()).toEqual({});
  expect(os.cpus).not.toHaveBeenCalled();
  expect(os.sysctl).not.toHaveBeenCalled();
  expect(reader.readMachineLoad()).toBe(reading);
  await vi.advanceTimersByTimeAsync(250);
  const first = await reading;
  expect(reader.loadForTurn()).toBe(first);
  expect(await reader.readMachineLoad()).toBe(first);
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(31_000);
  expect(os.statfs).toHaveBeenCalledTimes(1);
  const pending = reader.readMachineLoad();
  expect(reader.loadForTurn()).toEqual({});
  await vi.advanceTimersByTimeAsync(250);
  await pending;
  expect(os.statfs).toHaveBeenCalledTimes(2);
  expect(os.cpus).toHaveBeenCalledTimes(4);
});

it("omits unreadable causes without losing the others or treating them as healthy", async () => {
  os.sysctl.mockRejectedValue(new Error());
  os.cpus.mockReturnValue([]);
  const diskOnly = await next();
  expect(reader.describeLoad(diskOnly, 2)).toBe(
    "This computer: 2 local chats working, disk none (100.0 of 500.0 GiB free)."
  );
  os.statfs.mockRejectedValue(new Error());
  os.cpus.mockImplementation(() => {
    throw new Error();
  });
  expect(reader.describeLoad(await next(), 0)).toBe("This computer: 0 local chats working.");
});

it("bounds an unresponsive home mount and never piles up filesystem reads", async () => {
  os.statfs.mockReturnValue(new Promise(() => {}));
  const first = reader.readMachineLoad();
  await vi.advanceTimersByTimeAsync(2000);
  expect((await first).disk).toBeUndefined();
  expect((await next()).memory?.grade).toBe("none");
  expect(os.statfs).toHaveBeenCalledTimes(1);
});

it("does not try Mac probes on Linux", async () => {
  os.platform.mockReturnValueOnce("linux");
  expect(await reader.readMachineLoad()).toEqual({});
  expect(os.cpus).not.toHaveBeenCalled();
  expect(os.sysctl).not.toHaveBeenCalled();
  expect(os.statfs).not.toHaveBeenCalled();
});
