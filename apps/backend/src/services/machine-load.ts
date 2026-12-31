// Read and grade the Mac's CPU, memory and disk on demand.
// A turn needs CPU and memory together. Only whoami asks about the disk.
import { execFile } from "node:child_process";
import { statfs } from "node:fs/promises";
import { cpus, homedir, loadavg, platform } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

export type LoadGrade = "none" | "elevated" | "severe";
export interface MachineLoad {
  cpu?: { grade: LoadGrade; perCore: number; idle: number };
  memory?: { grade: LoadGrade; level: number };
  disk?: { grade: LoadGrade; free: number; total: number };
}

const execFileAsync = promisify(execFile);
const GiB = 1024 ** 3;
const FRESH_MS = 5000;
const TIMEOUT_MS = 2000;

function ticks() {
  const cores = cpus();
  let idle = 0;
  let total = 0;
  for (const { times } of cores) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { count: cores.length, idle, total };
}

// Keep a grade until the queue shrinks or the CPUs have time to spare.
// A missed reading says nothing about recovery.
let cpuGrade: LoadGrade = "none";

async function cpu(): Promise<MachineLoad["cpu"]> {
  const before = ticks();
  await delay(100);
  const after = ticks();
  if (!after.count || before.count !== after.count || after.total <= before.total) return;
  const idle = (after.idle - before.idle) / (after.total - before.total);
  const perCore = loadavg()[0] / after.count;
  if (!(idle >= 0 && idle <= 1 && perCore >= 0 && Number.isFinite(perCore))) return;
  const busy = (enter: number, hold: number, held: boolean) =>
    perCore >= (held ? hold : enter) && idle < (held ? 0.25 : 0.1);
  if (busy(3, 1.2, cpuGrade === "severe")) cpuGrade = "severe";
  else if (busy(1.5, 0.6, cpuGrade !== "none")) cpuGrade = "elevated";
  else cpuGrade = "none";
  return { grade: cpuGrade, perCore, idle };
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

async function disk(): Promise<MachineLoad["disk"]> {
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
  let grade: LoadGrade = "none";
  if (free < Math.min(5 * GiB, total * 0.05)) grade = "severe";
  else if (free < Math.min(20 * GiB, total * 0.15)) grade = "elevated";
  return { grade, free, total };
}

function share<T>(measure: () => Promise<T>) {
  let reading: Promise<T | undefined> | undefined;
  let until = 0;
  return (now: number) => {
    if (!reading || now >= until) {
      reading = measure().catch(() => undefined);
      until = now + FRESH_MS;
    }
    return reading;
  };
}

const readCpu = share(cpu);
const readMemory = share(memory);
const readDisk = share(disk);

export async function readMachineLoad({
  includeDisk,
}: {
  includeDisk: boolean;
}): Promise<MachineLoad> {
  if (platform() !== "darwin") return {};
  const now = performance.now();
  const [cpu, memory, disk] = await Promise.all([
    readCpu(now),
    readMemory(now),
    includeDisk ? readDisk(now) : undefined,
  ]);
  return { cpu, memory, disk };
}

export function pressureOf({ cpu, memory }: MachineLoad): LoadGrade | undefined {
  if (!cpu || !memory) return;
  if (cpu.grade === "severe" || memory.grade === "severe") return "severe";
  if (cpu.grade === "elevated" || memory.grade === "elevated") return "elevated";
  return "none";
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
