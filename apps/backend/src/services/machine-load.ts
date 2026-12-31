// Read and grade pressure on this computer. A burst of requests shares one sample.
// A local turn takes the latest reading without waiting. Only whoami waits for a fresh one.
import { execFile } from "node:child_process";
import { statfs } from "node:fs/promises";
import { cpus, homedir, loadavg, platform } from "node:os";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

type Grade = "none" | "elevated" | "severe";
export interface MachineLoad {
  cpu?: { grade: Grade; perCore: number; idle: number };
  memory?: { grade: Grade; level: number };
  disk?: { grade: Grade; free: number; total: number };
}

const execFileAsync = promisify(execFile);
const GiB = 1024 ** 3;
const FRESH_MS = 5000;
const MAX_AGE_MS = 30_000;
const TIMEOUT_MS = 2000;

// Elevated slows agents down. Severe can stall a job or make it fail.
// Keep each grade until well past its threshold on the way back.
function grade(
  previous: Grade | undefined,
  meets: (level: "severe" | "elevated", held: boolean) => boolean
): Grade {
  if (meets("severe", previous === "severe")) return "severe";
  if (meets("elevated", previous === "elevated" || previous === "severe")) return "elevated";
  return "none";
}

function ticks() {
  const cores = cpus();
  let idle = 0;
  let total = 0;
  for (const { times } of cores) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { count: cores.length, idle, total, at: performance.now() };
}

let lastTicks: ReturnType<typeof ticks> | undefined;

async function cpu(previous?: Grade): Promise<MachineLoad["cpu"]> {
  let before = lastTicks;
  // After a gap, measure idleness over a short interval instead of the whole gap.
  if (!before || performance.now() - before.at > MAX_AGE_MS) {
    before = ticks();
    await delay(250);
  }
  const after = ticks();
  lastTicks = after;
  if (!after.count || before.count !== after.count || after.total <= before.total) return;
  const idle = (after.idle - before.idle) / (after.total - before.total);
  const perCore = loadavg()[0] / after.count;
  if (!(idle >= 0 && idle <= 1 && perCore >= 0 && Number.isFinite(perCore))) return;
  // A long queue alone can mean I/O. Count it only while the CPUs are busy.
  const pressure = grade(previous, (level, held) => {
    const threshold = level === "severe" ? 3 : 1.5;
    return perCore >= threshold * (held ? 0.4 : 1) && idle < (held ? 0.25 : 0.1);
  });
  return { grade: pressure, perCore, idle };
}

async function memory(): Promise<MachineLoad["memory"]> {
  const { stdout } = await execFileAsync(
    "/usr/sbin/sysctl",
    ["-n", "kern.memorystatus_vm_pressure_level"],
    { timeout: TIMEOUT_MS }
  );
  const level = Number(stdout);
  if (level === 1) return { level, grade: "none" };
  if (level === 2) return { level, grade: "elevated" };
  if (level === 4) return { level, grade: "severe" };
}

let checkingDisk = false;

async function disk(previous?: Grade): Promise<MachineLoad["disk"]> {
  // A home folder can be on an unresponsive mount. statfs cannot be cancelled.
  if (checkingDisk) return;
  const stats = statfs(homedir()).finally(() => {
    checkingDisk = false;
  });
  checkingDisk = true;
  const timeout = Promise.withResolvers<undefined>();
  const timer = setTimeout(timeout.resolve, TIMEOUT_MS);
  const result = await Promise.race([stats, timeout.promise]).finally(() => clearTimeout(timer));
  if (!result) return;
  const { blocks, bsize, bavail } = result;
  const total = blocks * bsize;
  const free = bavail * bsize;
  if (!(total > 0 && free >= 0 && free <= total && Number.isFinite(total))) return;
  const pressure = grade(previous, (level, held) => {
    const floor =
      level === "severe" ? Math.min(5 * GiB, total * 0.05) : Math.min(20 * GiB, total * 0.15);
    return free < floor * (held ? 1.25 : 1);
  });
  return { grade: pressure, free, total };
}

let last: MachineLoad = {};
let measuredAt = -Infinity;
let reading: Promise<MachineLoad> | undefined;

async function sample(): Promise<MachineLoad> {
  // Even starting sysctl and counting CPU ticks can wait until after the caller returns.
  await setImmediate();
  const previous = loadForTurn();
  const [processor, ram, storage] = await Promise.all([
    cpu(previous.cpu?.grade).catch(() => undefined),
    memory().catch(() => undefined),
    disk(previous.disk?.grade).catch(() => undefined),
  ]);
  last = { cpu: processor, memory: ram, disk: storage };
  measuredAt = performance.now();
  reading = undefined;
  return last;
}

export function readMachineLoad(): Promise<MachineLoad> {
  if (platform() !== "darwin" || performance.now() - measuredAt < FRESH_MS)
    return Promise.resolve(last);
  return (reading ??= sample());
}

export function loadForTurn(): MachineLoad {
  return performance.now() - measuredAt > MAX_AGE_MS ? {} : last;
}

export function describeLoad({ cpu, memory, disk }: MachineLoad, working: number) {
  const facts = [`${working} local ${working === 1 ? "chat" : "chats"} working`];
  if (cpu)
    facts.push(
      `CPU ${cpu.grade} (${cpu.perCore.toFixed(2)} load per core, ${Math.round(cpu.idle * 100)}% idle)`
    );
  if (memory) facts.push(`memory ${memory.grade} (macOS pressure level ${memory.level})`);
  if (disk)
    facts.push(
      `disk ${disk.grade} (${(disk.free / GiB).toFixed(1)} of ${(disk.total / GiB).toFixed(1)} GiB free)`
    );
  return `This computer: ${facts.join(", ")}.`;
}
