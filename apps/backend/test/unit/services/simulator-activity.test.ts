import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "@shared/schema";
import { SimulatorActivity } from "../../../src/services/device-hub/simulator-activity";
import { deviceSets, shutDownSimulator } from "../../../src/services/device-hub/simctl";
import {
  pruneWorkspaceSimulators,
  runSimulatorAction,
} from "../../../src/services/device-hub/simulator-cleanup";
import { agentHoldsSimulator } from "../../../src/services/device-use";
import { holdingTurn } from "../../../src/services/agent/chat-turn";

let db: Database.Database;
vi.mock("../../../src/lib/database", () => ({ getDatabase: () => db }));
vi.mock("../../../src/services/query-engine", () => ({ invalidate: vi.fn() }));
vi.mock("../../../src/services/agent/chat-turn", () => ({ holdingTurn: vi.fn() }));
vi.mock("../../../src/services/device-use", () => ({ agentHoldsSimulator: vi.fn() }));
vi.mock("../../../src/services/device-hub/simctl", async (original) => ({
  ...(await original<typeof import("../../../src/services/device-hub/simctl")>()),
  deviceSets: vi.fn(),
  shutDownSimulator: vi.fn(async () => ({ stdout: "", stderr: "" })),
  simulatorFolders: async () => null,
}));

const ids = ["A", "B", "C", "D", "E", "F"].map((i) => "00000000-0000-4000-8000-00000000000" + i);
const [a, b, c, d, e, personal] = ids;
const views = new Set<string>();
const hub = { endpoint: null, viewedSimulators: () => views, retireAfterShutdown: vi.fn() };
let activity: SimulatorActivity;
const booted = new Set<string>();
const list = () => [
  [
    "ios",
    ids.map((udid) => ({
      udid,
      name: udid,
      isAvailable: true,
      state: booted.has(udid) ? "Booted" : "Shutdown",
    })),
  ] as [string, { udid: string; name: string; state: string; isAvailable: boolean }[]],
];
const minute = 60000;
beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  db = new Database(":memory:");
  db.exec(SCHEMA_SQL);
  db.exec("INSERT INTO repositories(id,name,root_path) VALUES('r','Deus','/test')");
  for (const name of ["Alpha", "Beta", "Gamma", "Delta", "Empty"]) {
    db.prepare(
      "INSERT INTO workspaces(id,repository_id,slug,title,state) VALUES(?,'r',?,?,'ready')"
    ).run(name, name, name + " workspace");
    db.prepare("INSERT INTO sessions(id,workspace_id) VALUES(?,?)").run(name, name);
  }
  for (const [index, name] of ["Alpha", "Beta", "Gamma", "Delta", "Delta"].entries()) {
    db.prepare("INSERT INTO workspace_simulators VALUES(?,?)").run(ids[index], name);
  }
  views.clear();
  booted.clear();
  booted.add(personal);
  vi.mocked(deviceSets).mockImplementation(async () => list());
  vi.mocked(shutDownSimulator).mockImplementation(async (id) => {
    booted.delete(id);
    return { stdout: "", stderr: "" };
  });
  activity = new SimulatorActivity(hub);
});
afterEach(() => {
  activity?.dispose();
  db.close();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("uses the startup inventory once and stops only an idle recorded copy after 30 minutes", async () => {
  booted.add(a);
  await pruneWorkspaceSimulators(activity.observe);
  await vi.advanceTimersByTimeAsync(30 * minute - 1);
  expect(shutDownSimulator).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(shutDownSimulator).toHaveBeenCalledExactlyOnceWith(a);
  await vi.advanceTimersByTimeAsync(60 * minute);
  expect(deviceSets).toHaveBeenCalledOnce();
  expect(shutDownSimulator).toHaveBeenCalledOnce();
});

it("stops tracking an idle copy already shut down outside Deus without polling Xcode", async () => {
  activity.started(a);
  vi.mocked(shutDownSimulator).mockRejectedValue(new Error("Already shut down"));
  await vi.advanceTimersByTimeAsync(30 * minute - 1);
  expect(deviceSets).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(60 * minute);
  expect(shutDownSimulator).toHaveBeenCalledExactlyOnceWith(a);
  expect(deviceSets).toHaveBeenCalledOnce();
});

it.each(["running", "missing", "unreadable"])(
  "waits another idle period after a failed stop if the copy is %s in Xcode",
  async (state) => {
    booted.add(a);
    activity.started(a);
    vi.mocked(shutDownSimulator).mockRejectedValueOnce(new Error("busy"));
    if (state === "missing") vi.mocked(deviceSets).mockResolvedValueOnce([]);
    if (state === "unreadable") vi.mocked(deviceSets).mockRejectedValueOnce(new Error("busy"));
    await vi.advanceTimersByTimeAsync(60 * minute - 1);
    expect(deviceSets).toHaveBeenCalledOnce();
    expect(shutDownSimulator).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(shutDownSimulator).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  }
);

it("learns of a direct boot at turn end only for a workspace that has copies", async () => {
  vi.stubEnv("DEUS_SIMULATOR_IDLE_MS", "500");
  booted.add(a);
  activity.released("Empty", "t", { ended: true });
  activity.released("Alpha", "t", { ended: false });
  expect(deviceSets).not.toHaveBeenCalled();
  await activity.released("Alpha", "t", { ended: true });
  expect(deviceSets).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(500);
  expect(shutDownSimulator).toHaveBeenCalledExactlyOnceWith(a);
});

it("ignores the development override in production and counts from a short turn's end", async () => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("DEUS_SIMULATOR_IDLE_MS", "50");
  booted.add(a);
  await activity.observe();
  await vi.advanceTimersByTimeAsync(29 * minute);
  await activity.released("Alpha", "t", { ended: true });
  await vi.advanceTimersByTimeAsync(30 * minute - 1);
  expect(shutDownSimulator).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(shutDownSimulator).toHaveBeenCalledExactlyOnceWith(a);
});

it.each(["viewer", "working", "starting", "claim or recording", "action"])(
  "resets the clock during a %s and after release",
  async (reason) => {
    booted.add(a);
    const pending = Promise.withResolvers<void>();
    if (reason === "viewer") views.add(a);
    if (reason === "working") db.exec("UPDATE sessions SET status='working' WHERE id='Alpha'");
    if (reason === "starting")
      vi.mocked(holdingTurn).mockReturnValue({ turnId: "t", phase: "preparing" });
    if (reason === "claim or recording") vi.mocked(agentHoldsSimulator).mockReturnValue(true);
    const action = reason === "action" ? runSimulatorAction(a, () => pending.promise) : null;
    await activity.observe();
    await vi.advanceTimersByTimeAsync(60 * minute);
    expect(shutDownSimulator).not.toHaveBeenCalled();
    views.clear();
    db.exec("UPDATE sessions SET status='idle'");
    vi.mocked(holdingTurn).mockReset();
    vi.mocked(agentHoldsSimulator).mockReset();
    pending.resolve();
    await action;
    await vi.advanceTimersByTimeAsync(30 * minute - 1);
    expect(shutDownSimulator).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(shutDownSimulator).toHaveBeenCalledExactlyOnceWith(a);
  }
);

it("gives a brief viewer its full idle period from the last use and forgets a removed record", async () => {
  booted.add(a);
  booted.add(b);
  await activity.observe();
  await vi.advanceTimersByTimeAsync(25 * minute);
  activity.used(a);
  db.prepare("DELETE FROM workspace_simulators WHERE udid=?").run(b);
  await vi.advanceTimersByTimeAsync(29 * minute);
  expect(shutDownSimulator).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(minute);
  expect(shutDownSimulator).toHaveBeenCalledExactlyOnceWith(a);
  expect(vi.getTimerCount()).toBe(0);
});

const start = (id: string, caller: "agent" | "person" = "agent") =>
  runSimulatorAction(id, () =>
    activity.boot("Delta", id, caller, async () => {
      booted.add(id);
    })
  );

it.each(["startup", "turn end", "boot admission"])(
  "ignores a stale shutdown in the list requested at %s before a boot finished",
  async (source) => {
    const old = list();
    const pending = Promise.withResolvers<typeof old>();
    vi.mocked(deviceSets).mockReturnValueOnce(pending.promise);
    const read =
      source === "startup"
        ? pruneWorkspaceSimulators(activity.observe)
        : source === "turn end"
          ? activity.released("Alpha", "t", { ended: true })
          : start(d);
    await vi.advanceTimersByTimeAsync(0);
    expect(deviceSets).toHaveBeenCalledOnce();
    booted.add(a);
    activity.started(a);
    pending.resolve(old);
    await read;
    await vi.advanceTimersByTimeAsync(30 * minute);
    expect(shutDownSimulator).toHaveBeenCalledWith(a);
  }
);

it("does not revive a stop that finished in the same millisecond as a pending Booted list", async () => {
  booted.add(a);
  activity.started(a);
  const pending = Promise.withResolvers<ReturnType<typeof list>>();
  vi.mocked(deviceSets).mockReturnValueOnce(pending.promise);
  const reading = activity.released("Alpha", "t", { ended: true });
  expect(deviceSets).toHaveBeenCalledOnce();
  activity.stopped(a);
  pending.resolve(list());
  await reading;
  await vi.advanceTimersByTimeAsync(31 * minute);
  expect(shutDownSimulator).not.toHaveBeenCalled();
});

it("accepts a running copy when a viewer leaves during every admission read", async () => {
  booted.add(d);
  activity.started(d);
  vi.mocked(deviceSets).mockImplementation(async () => {
    activity.used(d);
    return list();
  });
  const boot = vi.fn(async () => {});
  await activity.boot("Delta", d, "agent", boot);
  expect(deviceSets).toHaveBeenCalledOnce();
  expect(boot).not.toHaveBeenCalled();
});

it.each([1, 2])("rechecks the boot target once if it changes during %i reads", async (changes) => {
  for (let i = 0; i < changes; i++) {
    vi.mocked(deviceSets).mockImplementationOnce(async () => {
      booted.add(d);
      const stale = list();
      booted.delete(d);
      activity.stopped(d);
      return stale;
    });
  }
  if (changes === 1) await start(d);
  else await expect(start(d)).rejects.toThrow(/try again/i);
  expect(deviceSets).toHaveBeenCalledTimes(2);
  expect(booted.has(d)).toBe(changes === 1);
});

it("neither makes room nor boots when Deus quits during admission", async () => {
  for (const id of [a, b, c]) booted.add(id);
  await activity.observe();
  vi.mocked(deviceSets).mockImplementationOnce(async () => {
    activity.dispose();
    return list();
  });
  await expect(start(d)).rejects.toThrow(/quit/i);
  expect(shutDownSimulator).not.toHaveBeenCalled();
  expect(booted.has(d)).toBe(false);
});

it("does not evict anyone on a failed or incomplete boot check, then accepts another request", async () => {
  for (const id of [a, b, c]) booted.add(id);
  await activity.observe();
  vi.mocked(deviceSets).mockRejectedValueOnce(new Error("EPIPE")).mockResolvedValueOnce([]);
  await expect(start(d, "person")).rejects.toThrow("which simulators are running");
  await expect(start(d)).rejects.toThrow("find this simulator");
  expect(shutDownSimulator).not.toHaveBeenCalled();
  await start(d);
  expect(shutDownSimulator).toHaveBeenCalledExactlyOnceWith(a);
  expect(booted.has(d)).toBe(true);
});

it("makes room for a boot by retiring the oldest idle channel through the running hub", async () => {
  for (const id of [a, b, c]) booted.add(id);
  await activity.observe();
  await vi.advanceTimersByTimeAsync(1);
  activity.used(a);
  views.add(c);
  const fetch = vi.fn(async () => Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetch);
  const running = { ...hub, endpoint: { origin: "http://localhost:3000", token: "token" } };
  const live = new SimulatorActivity(running);
  await live.observe();
  await vi.advanceTimersByTimeAsync(1);
  live.used(a);
  try {
    await live.boot("Delta", d, "person", async () => {
      booted.add(d);
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "http://localhost:3000/vendor/serve-sim/grid/api/shutdown",
      expect.objectContaining({ body: JSON.stringify({ udid: b }) })
    );
    expect(running.retireAfterShutdown).toHaveBeenCalledExactlyOnceWith(b);
    expect(shutDownSimulator).not.toHaveBeenCalled();
  } finally {
    live.dispose();
  }
});

it("names busy workspaces to the agent, but lets the person start and never stops a busy copy", async () => {
  for (const id of [a, b, c]) booted.add(id);
  views.add(a);
  db.exec("UPDATE sessions SET status='working' WHERE id='Beta'");
  vi.mocked(agentHoldsSimulator).mockImplementation((id) => id === c);
  await expect(start(d)).rejects.toThrow(
    /Alpha workspace.*Beta workspace.*Gamma workspace.*Wait.*do not start.*agent-device/
  );
  expect(booted.has(d)).toBe(false);
  await start(d, "person");
  expect(booted.has(d)).toBe(true);
  expect(shutDownSimulator).not.toHaveBeenCalled();
});

it("serializes simultaneous boots at the cap and never evicts a pending action", async () => {
  booted.add(a);
  booted.add(b);
  views.add(a);
  db.exec("UPDATE sessions SET status='working' WHERE id='Delta'");
  const pending = Promise.withResolvers<void>();
  const busy = runSimulatorAction(b, () => pending.promise);
  try {
    const starts = await Promise.allSettled([start(d), start(e)]);
    expect(starts.map((s) => s.status)).toEqual(["fulfilled", "rejected"]);
    expect(shutDownSimulator).not.toHaveBeenCalled();
  } finally {
    pending.resolve();
    await busy;
  }
});
