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
  setTimeout: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
}));

let reader: typeof import("../../../src/services/machine-load");
let idle: number;
let user: number;
function counters(load: number, idlePercent: number) {
  os.loadavg.mockReturnValue([load]);
  os.cpus.mockImplementation(() => {
    idle += idlePercent;
    user += (100 - idlePercent) / 4;
    return Array(2).fill({ times: { idle, user, sys: user, irq: user, nice: user } });
  });
}
function space(free: number, total = 500) {
  os.statfs.mockResolvedValue({ blocks: total, bsize: 1024 ** 3, bavail: free });
}
async function next() {
  await vi.advanceTimersByTimeAsync(5000);
  const sample = reader.readMachineLoad({ includeDisk: true });
  await vi.advanceTimersByTimeAsync(100);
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
    [2.4, 24, "severe"],
    [2, 24, "elevated"],
    [1.2, 24, "elevated"],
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
  expect(os.sysctl).toHaveBeenCalledWith(
    "/usr/sbin/sysctl",
    ["-n", "kern.memorystatus_vm_pressure_level"],
    { timeout: 2000 }
  );
});

it.each(["missing cores", "changed core count", "stalled counters"])(
  "keeps the last successful CPU grade through %s and a long pause",
  async (fault) => {
    counters(6.4, 3);
    expect((await next()).cpu?.grade).toBe("severe");
    const cores = os.cpus();
    if (fault === "missing cores") os.cpus.mockReturnValue([]);
    if (fault === "changed core count") os.cpus.mockReturnValueOnce(cores.slice(1));
    if (fault === "stalled counters") os.cpus.mockReturnValueOnce(cores).mockReturnValueOnce(cores);
    expect((await next()).cpu).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000);
    counters(5.9, 11);
    expect((await next()).cpu?.grade).toBe("severe");
  }
);

it("grades disk space against the smaller floor on each read", async () => {
  for (const [total, free, grade] of [
    [500, 20, "none"],
    [500, 19, "elevated"],
    [500, 4, "severe"],
    [500, 5, "elevated"],
    [500, 20, "none"],
    [40, 6, "none"],
    [40, 2, "elevated"],
    [40, 1, "severe"],
    [40, 3, "elevated"],
  ] as const) {
    space(free, total);
    expect((await next()).disk?.grade).toBe(grade);
  }
});

it("shares a short CPU window and reads the disk only for whoami", async () => {
  const turn = reader.readMachineLoad({ includeDisk: false });
  expect(os.statfs).not.toHaveBeenCalled();
  const who = reader.readMachineLoad({ includeDisk: true });
  await vi.advanceTimersByTimeAsync(100);
  expect((await turn).cpu).toBe((await who).cpu);
  expect((await turn).disk).toBeUndefined();
  expect(await reader.readMachineLoad({ includeDisk: true })).toEqual(await who);
  expect(os.cpus).toHaveBeenCalledTimes(2);
  expect(os.sysctl).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(4899);
  expect((await reader.readMachineLoad({ includeDisk: false })).cpu).toBe((await turn).cpu);
  await vi.advanceTimersByTimeAsync(1);
  expect(os.statfs).toHaveBeenCalledTimes(1);
  counters(7, 1);
  const nextTurn = reader.readMachineLoad({ includeDisk: false });
  await vi.advanceTimersByTimeAsync(100);
  expect(reader.pressureOf(await nextTurn)).toBe("severe");
  expect(os.cpus).toHaveBeenCalledTimes(4);
  expect(os.statfs).toHaveBeenCalledTimes(1);
});

it("reports even a full home disk in whoami without slowing a chat for it", async () => {
  space(0);
  const load = await next();
  expect(reader.pressureOf(load)).toBe("none");
  expect(reader.describeLoad(load, 1)).toContain("disk severe (0.0 of 500.0 GiB free)");
});

it("omits unreadable causes without losing the others or treating them as healthy", async () => {
  os.sysctl.mockRejectedValue(new Error());
  os.cpus.mockReturnValue([]);
  const diskOnly = await next();
  expect(reader.pressureOf(diskOnly)).toBeUndefined();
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
  const slow = Promise.withResolvers<void>();
  os.statfs.mockReturnValueOnce(slow.promise);
  const first = reader.readMachineLoad({ includeDisk: true });
  const turn = reader.readMachineLoad({ includeDisk: false });
  await vi.advanceTimersByTimeAsync(100);
  expect(reader.pressureOf(await turn)).toBe("none");
  await vi.advanceTimersByTimeAsync(1900);
  expect((await first).disk).toBeUndefined();
  expect((await next()).memory?.grade).toBe("none");
  expect(os.statfs).toHaveBeenCalledTimes(1);
  slow.reject(new Error("mount unavailable"));
  expect((await next()).disk?.grade).toBe("none");
  expect(os.statfs).toHaveBeenCalledTimes(2);
});

it("does not try Mac probes on Linux", async () => {
  os.platform.mockReturnValueOnce("linux");
  expect(await reader.readMachineLoad({ includeDisk: true })).toEqual({});
  expect(os.cpus).not.toHaveBeenCalled();
  expect(os.sysctl).not.toHaveBeenCalled();
  expect(os.statfs).not.toHaveBeenCalled();
});
