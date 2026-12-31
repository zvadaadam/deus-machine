import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as api from "@shared/api/device-hub";
import { SCHEMA_SQL } from "@shared/schema";
import handlers from "../../../src/api/device-hub";
import { deviceHub } from "../../../src/services/device-hub";
import { agentHoldsSimulator } from "../../../src/services/device-use";
import { shutDownArchivedSimulators } from "../../../src/services/device-hub/devices";
import {
  deviceSets,
  listDevices,
  shutDownSimulator,
  simulatorInventory,
} from "../../../src/services/device-hub/simctl";
import {
  pruneWorkspaceSimulators,
  workspaceSimulators,
} from "../../../src/services/device-hub/simulator-cleanup";
import { subscribe } from "../../../src/services/streams";
import { operations } from "../../helpers";

let db: Database.Database;
const simctl = vi.hoisted(() =>
  vi.fn<(args: string[]) => Promise<{ stdout: string; stderr: string }>>()
);
vi.mock("../../../src/lib/database", () => ({ getDatabase: () => db }));
vi.mock("../../../src/services/device-use", () => ({ agentHoldsSimulator: vi.fn() }));
vi.mock("../../../src/services/ws.service", () => ({
  getConnection: () => ({ caller: { kind: "window" } }),
  sendFrame: vi.fn(),
}));
vi.mock("../../../src/services/device-hub", () => ({
  deviceHub: {
    endpoint: { origin: "http://127.0.0.1:4000", token: "test-token" },
    follow: vi.fn(),
    isStopped: vi.fn(),
    simulators: {
      started: vi.fn(),
      stopped: vi.fn(),
      boot: vi.fn((_w, _id, _caller, boot) => boot()),
    },
    forgetBoot: vi.fn(),
    retireAfterShutdown: vi.fn(),
    viewedSimulators: vi.fn(() => new Set()),
  },
}));
vi.mock("../../../src/services/device-hub/simctl", async (original) => ({
  ...(await original<typeof import("../../../src/services/device-hub/simctl")>()),
  deviceSets: vi.fn(),
  simulatorFolders: vi.fn(async () => null),
  shutDownSimulator: vi.fn(),
  listDevices: vi.fn(),
  simulatorInventory: vi.fn(),
  simctl,
}));
vi.mock("../../../src/services/device-hub/support", () => ({
  deviceToolchains: async () => ({ androidSdk: null }),
  hasSimulatorToolchain: async () => true,
}));

const call = operations(handlers);
const original = {
  udid: "00000000-0000-4000-8000-000000000001",
  name: "iPhone 17 Pro",
  runtime: "iOS 27.0",
  state: "Booted",
  isAvailable: true,
  deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
  runtimeIdentifier: "com.apple.CoreSimulator.SimRuntime.iOS-27-0",
};
const copyId = "00000000-0000-4000-8000-00000000000A";
const otherId = "00000000-0000-4000-8000-00000000000B";
const create = (workspaceId: string, sourceId = original.udid) =>
  call(api.createWorkspaceSimulator, { workspaceId, sourceId });
const inventory = async (workspaceId: string) =>
  (await call(api.deviceHubDevices, { workspaceId })).devices;
const fetch = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  db = new Database(":memory:");
  db.exec(SCHEMA_SQL);
  db.exec(`INSERT INTO repositories (id,name,root_path) VALUES ('r','App','/fixture');
    INSERT INTO workspaces (id,repository_id,slug,title,state) VALUES
     ('one','r','one','Checkout','ready'),('two','r','two',NULL,'ready'),
     ('archived','r','old',NULL,'archived'), ('pending','r','new',NULL,'initializing');
    INSERT INTO workspaces (id,repository_id,slug,kind,state) VALUES ('cloud','r','cloud','cloud','ready');`);
  vi.stubGlobal("fetch", fetch);
  fetch.mockImplementation(() => Response.json({ simulators: [], emulators: [], errors: [] }));
  vi.mocked(listDevices).mockResolvedValue([original]);
  vi.mocked(simulatorInventory).mockImplementation(async () => ({
    devices: await listDevices(),
    groups: [],
  }));
  simctl.mockResolvedValue({ stdout: copyId + "\n", stderr: "" });
});
afterEach(() => {
  db.close();
  vi.unstubAllGlobals();
});

it("creates only on request, reuses the workspace’s model and runtime, and never copies app data", async () => {
  expect(await inventory("one")).toMatchObject([
    { id: original.udid, owner: { kind: "personal" } },
  ]);
  expect(simctl).not.toHaveBeenCalled();
  const [copy, same] = await Promise.all([create("one"), create("one")]);
  expect(copy).toEqual({
    id: copyId,
    platform: "ios",
    name: original.name,
    version: original.runtime,
    booted: false,
    owner: { kind: "workspace" },
  });
  expect(same).toEqual(copy);
  expect(simctl).toHaveBeenCalledExactlyOnceWith(
    [
      "create",
      expect.stringMatching(/^iPhone 17 Pro \(Deus [0-9a-f]{8}\)$/),
      original.deviceTypeIdentifier,
      original.runtimeIdentifier,
    ],
    { timeout: 90_000 }
  );
  const first = { ...original, name: "Renamed in Xcode", udid: copyId, state: "Shutdown" };
  vi.mocked(listDevices).mockResolvedValue([original, first]);
  expect(await create("one")).toEqual({ ...copy, name: first.name });
  expect(simctl).toHaveBeenCalledOnce();
  expect(await inventory("two")).toMatchObject([
    { id: original.udid, owner: { kind: "personal" } },
    { id: copyId, owner: { kind: "other", name: "Checkout" } },
  ]);
  simctl.mockResolvedValueOnce({ stdout: otherId, stderr: "" });
  const second = await create("two", copyId.toLowerCase());
  expect(second).toMatchObject({ id: otherId, owner: { kind: "workspace" }, booted: false });
  expect(simctl.mock.calls.map(([args]) => args[0])).toEqual(["create", "create"]);
  vi.mocked(listDevices).mockResolvedValue([original, first, { ...first, udid: otherId }]);
  expect((await inventory("one")).map((d) => d.owner)).toEqual([
    { kind: "personal" },
    { kind: "workspace" },
    { kind: "other", name: "two" },
  ]);
});

it("deletes a copy that Xcode finishes after its workspace is gone", async () => {
  vi.mocked(deviceSets).mockResolvedValue([
    [original.runtimeIdentifier, [original, { ...original, udid: copyId, state: "Shutdown" }]],
  ]);
  simctl.mockImplementationOnce(async () => {
    db.prepare("DELETE FROM workspaces WHERE id='one'").run();
    return { stdout: copyId, stderr: "" };
  });
  await expect(create("one")).rejects.toThrow("workspace on this Mac");
  await vi.waitFor(() => expect(workspaceSimulators().udids).toEqual([]));
  expect(simctl.mock.calls.map(([args]) => args).slice(1)).toEqual([["delete", copyId]]);
});

it.each([
  ["booted", "simulator ID is invalid"],
  [copyId.toLowerCase(), "another workspace"],
])("refuses power changes and subscriptions for %s before discovery", async (identity, reason) => {
  db.prepare("INSERT INTO workspace_simulators VALUES (?, 'one')").run(copyId);
  const target = { workspaceId: "two", platform: "ios", identity } as const;
  const scope = { workspaceId: target.workspaceId, deviceId: identity };
  await expect.soft(call(api.startHubDevice, { ...target, boot: true })).rejects.toThrow(reason);
  await expect.soft(call(api.shutDownHubDevice, target)).rejects.toThrow(reason);
  await expect
    .soft(call(api.eraseWorkspaceSimulator, { workspaceId: target.workspaceId, udid: identity }))
    .rejects.toThrow(reason);
  expect
    .soft(() =>
      subscribe("window", "id", api.deviceHubStatus, {
        ...scope,
        platform: "ios",
        displayedInstance: "hub",
      })
    )
    .toThrow(reason);
  expect.soft(() => subscribe("window", "power", api.simulatorPower, scope)).toThrow(reason);
  expect(deviceHub.follow).not.toHaveBeenCalled();
  expect(listDevices).not.toHaveBeenCalled();
  expect(deviceSets).not.toHaveBeenCalled();
  expect(simctl).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it("guards starting another workspace’s simulator, even after it is removed", async () => {
  await create("one");
  const booted = {
    id: copyId,
    platform: "ios",
    name: original.name,
    version: original.runtime,
    physical: false,
    booted: true,
  };
  fetch.mockImplementation((url: string) =>
    Response.json(
      url.endsWith("/api/devices")
        ? { simulators: [booted], emulators: [], errors: [] }
        : { ok: true }
    )
  );
  const target = { workspaceId: "two", platform: "ios", identity: copyId, boot: false } as const;
  await expect(call(api.startHubDevice, target)).rejects.toThrow("another workspace");
  await expect(call(api.startHubDevice, { ...target, boot: true })).rejects.toThrow(
    "another workspace"
  );
  expect(fetch).not.toHaveBeenCalled();

  const started = await call(api.startHubDevice, {
    ...target,
    workspaceId: "one",
    identity: copyId.toLowerCase(),
  });
  expect(started).toMatchObject({ id: copyId, owner: { kind: "workspace" }, booted: true });
  expect(deviceHub.simulators.started).toHaveBeenCalledWith(copyId);
  expect(deviceHub.simulators.boot).not.toHaveBeenCalled();
  expect(JSON.parse(fetch.mock.lastCall![1].body)).toEqual({ udid: copyId });

  db.prepare("DELETE FROM workspaces WHERE id='one'").run();
  expect((await inventory("two")).map((d) => d.id)).toEqual([original.udid]);
  await expect(call(api.startHubDevice, target)).rejects.toThrow("pending deletion");
  expect(simctl).toHaveBeenCalledOnce();
});

it("keeps a failed delete out of the picker and retries only unfinished work at startup", async () => {
  await create("one");
  const copy = {
    ...original,
    udid: copyId,
    name: "Renamed",
    state: "Shutdown",
    isAvailable: false,
  };
  vi.mocked(deviceSets).mockResolvedValue([[original.runtimeIdentifier, [original, copy]]]);
  vi.mocked(listDevices).mockResolvedValue([original, copy]);
  simctl.mockRejectedValueOnce(new Error("busy"));
  await call(api.deleteWorkspaceSimulators, { confirmed: [copyId] });
  await vi.waitFor(() => expect(workspaceSimulators().deleting).toBe(false));
  expect(await call(api.workspaceSimulators)).toMatchObject({ pending: 1, udids: [copyId] });
  expect((await inventory("one")).map((d) => d.id)).toEqual([original.udid]);
  await expect(
    call(api.startHubDevice, { workspaceId: "one", platform: "ios", identity: copyId, boot: true })
  ).rejects.toThrow("pending deletion");
  vi.mocked(agentHoldsSimulator).mockReturnValue(true);
  await expect(call(api.deleteWorkspaceSimulators, { confirmed: [copyId] })).rejects.toThrow(
    "Nothing was deleted"
  );
  copy.state = "Booted";
  await pruneWorkspaceSimulators();
  expect(agentHoldsSimulator).toHaveBeenLastCalledWith(copyId);
  expect(shutDownSimulator).not.toHaveBeenCalled();
  expect(simctl).toHaveBeenCalledTimes(2);
  expect(workspaceSimulators().pending).toBe(1);
  // A new recording can also start while Xcode is shutting down.
  vi.mocked(agentHoldsSimulator).mockReturnValueOnce(false);
  vi.mocked(shutDownSimulator).mockResolvedValueOnce({ stdout: "", stderr: "" });
  await pruneWorkspaceSimulators();
  expect(shutDownSimulator).toHaveBeenCalledExactlyOnceWith(copyId);
  expect(simctl).toHaveBeenCalledTimes(2);
  expect(workspaceSimulators().pending).toBe(1);
  vi.mocked(agentHoldsSimulator).mockReturnValue(false);
  copy.state = "Shutdown";
  vi.mocked(deviceSets).mockRejectedValueOnce(new Error("no Xcode"));
  pruneWorkspaceSimulators();
  await vi.waitFor(() => expect(workspaceSimulators().deleting).toBe(false));
  expect(workspaceSimulators().pending).toBe(1);
  pruneWorkspaceSimulators();
  pruneWorkspaceSimulators();
  await vi.waitFor(() => expect(workspaceSimulators().udids).toEqual([]));
  expect(simctl.mock.calls.slice(1).map(([args]) => args)).toEqual([
    ["delete", copyId],
    ["delete", copyId],
  ]);
});

it("refuses the whole Settings action on a stale confirmation, a viewer or a busy workspace", async () => {
  await create("one");
  simctl.mockResolvedValueOnce({ stdout: otherId, stderr: "" });
  await create("two");
  const remove = (confirmed = [copyId, otherId]) =>
    call(api.deleteWorkspaceSimulators, { confirmed });
  await expect(remove([copyId])).rejects.toThrow("changed");
  await expect(remove([original.udid, otherId])).rejects.toThrow("changed");
  vi.mocked(deviceHub.viewedSimulators).mockReturnValueOnce(new Set([copyId]));
  await expect(remove()).rejects.toThrow("Nothing was deleted");
  db.exec("INSERT INTO sessions (id,workspace_id,status) VALUES ('busy','two','working')");
  await expect(remove()).rejects.toThrow("Nothing was deleted");
  expect(workspaceSimulators()).toEqual({ udids: [copyId, otherId], pending: 0, deleting: false });
  expect(deviceSets).not.toHaveBeenCalled();
  expect(simctl).toHaveBeenCalledTimes(2);
});

it("ends tracking on archive when Xcode confirms the copy was already off after a failed stop", async () => {
  await create("one");
  fetch.mockResolvedValueOnce(Response.json({ ok: false }));
  vi.mocked(deviceSets).mockResolvedValue([
    [original.runtimeIdentifier, [{ ...original, udid: copyId, state: "Shutdown" }]],
  ]);
  shutDownArchivedSimulators(deviceHub, ["one"]);
  await vi.waitFor(() =>
    expect(deviceHub.simulators.stopped).toHaveBeenCalledExactlyOnceWith(copyId)
  );
  expect(deviceHub.retireAfterShutdown).not.toHaveBeenCalled();
  expect(deviceSets).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledOnce();
});

it("lets archive return during a boot and retires the input channel after that boot", async () => {
  await create("one");
  vi.mocked(listDevices).mockResolvedValue([{ ...original, udid: copyId, state: "Shutdown" }]);
  const boot = Promise.withResolvers<{ stdout: string; stderr: string }>();
  simctl.mockReturnValueOnce(boot.promise);
  fetch.mockImplementation((url: string) =>
    Response.json(
      url.endsWith("/api/devices") ? { simulators: [], emulators: [], errors: [] } : { ok: true }
    )
  );
  const start = call(api.startHubDevice, {
    workspaceId: "one",
    platform: "ios",
    identity: copyId,
    boot: true,
  });
  await vi.waitFor(() => expect(simctl.mock.lastCall?.[0]).toEqual(["boot", copyId]));
  try {
    expect(deviceHub.simulators.boot).toHaveBeenCalledWith(
      "one",
      copyId,
      "person",
      expect.any(Function),
      undefined
    );
    await expect(call(api.deleteWorkspaceSimulators, { confirmed: [copyId] })).rejects.toThrow(
      "Nothing was deleted"
    );
    db.exec("UPDATE workspaces SET state='archived' WHERE id='one'");
    shutDownArchivedSimulators(deviceHub, ["one"]);
    expect(fetch).toHaveBeenCalledOnce();
  } finally {
    boot.resolve({ stdout: "", stderr: "" });
    await start;
  }
  await vi.waitFor(() =>
    expect(deviceHub.retireAfterShutdown).toHaveBeenCalledExactlyOnceWith(copyId)
  );
  expect(new URL(fetch.mock.lastCall![0]).pathname).toBe("/vendor/serve-sim/grid/api/shutdown");
  expect(JSON.parse(fetch.mock.lastCall![1].body)).toEqual({ udid: copyId });
  expect(workspaceSimulators().udids).toEqual([copyId]);
});

it("keeps builds with the same iOS version separate and never adopts an unregistered copy by name", async () => {
  await create("one");
  const specific = {
    ...original,
    runtimeIdentifier: original.runtimeIdentifier + "-iPhone19-4",
  };
  const unclaimed = {
    ...original,
    udid: "00000000-0000-4000-8000-00000000000C",
    name: "iPhone 17 Pro (Deus abcdef01)",
  };
  vi.mocked(listDevices).mockResolvedValue([specific, { ...original, udid: copyId }, unclaimed]);
  expect((await inventory("one"))[2].owner?.kind).toBe("other");
  simctl.mockResolvedValueOnce({ stdout: otherId, stderr: "" });
  expect(await create("one")).toMatchObject({ id: otherId, booted: false });
  expect(simctl.mock.lastCall?.[0][3]).toBe(specific.runtimeIdentifier);
});

it("allows only the owning workspace to shut down its copy", async () => {
  await create("one");
  const simulator = {
    id: copyId,
    name: "iPhone 17 Pro (Deus abcdef01)",
    version: original.runtime,
    booted: true,
    physical: false,
    platform: "ios",
  };
  fetch.mockImplementation((url: string) =>
    Response.json(
      url.endsWith("/api/devices")
        ? { simulators: [simulator], emulators: [], errors: [] }
        : { ok: true, errors: [] }
    )
  );
  const target = { identity: copyId, platform: "ios" } as const;
  await expect(call(api.shutDownHubDevice, { ...target, workspaceId: "archived" })).rejects.toThrow(
    "ready workspace"
  );
  await expect(call(api.shutDownHubDevice, { ...target, workspaceId: "two" })).rejects.toThrow(
    "another workspace"
  );
  expect(fetch).not.toHaveBeenCalled();
  expect(deviceHub.forgetBoot).not.toHaveBeenCalled();
  await expect(
    call(api.shutDownHubDevice, { ...target, workspaceId: "one", identity: copyId.toLowerCase() })
  ).resolves.toBeUndefined();
  expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    "/api/devices",
    "/vendor/serve-sim/grid/api/shutdown",
  ]);
  expect(fetch.mock.lastCall![1].method).toBe("POST");
  expect(JSON.parse(fetch.mock.lastCall![1].body)).toEqual({ udid: copyId });
  expect(vi.mocked(deviceHub.forgetBoot).mock.calls).toEqual([[copyId]]);
  expect(simctl).toHaveBeenCalledOnce();
});

it("keeps reboot detection when the simulator was already off outside Deus", async () => {
  vi.mocked(listDevices).mockResolvedValue([{ ...original, state: "Shutdown" }]);
  await call(api.shutDownHubDevice, {
    workspaceId: "one",
    platform: "ios",
    identity: original.udid,
  });
  expect(fetch.mock.calls.map(([, options]) => options.method)).toEqual(["GET"]);
  expect(deviceHub.forgetBoot).not.toHaveBeenCalled();
});

it("does not clear a replacement hub's boot when the previous hub finishes shutting down a simulator", async () => {
  const previous = deviceHub.endpoint;
  fetch
    .mockImplementationOnce(() => Response.json({ simulators: [], emulators: [], errors: [] }))
    .mockImplementationOnce(() => {
      deviceHub.endpoint = { origin: "http://127.0.0.1:4001", token: "next-token" };
      return Response.json({ ok: true });
    });
  try {
    await call(api.shutDownHubDevice, {
      workspaceId: "one",
      platform: "ios",
      identity: original.udid,
    });
    expect(fetch.mock.lastCall![1].method).toBe("POST");
    expect(deviceHub.forgetBoot).not.toHaveBeenCalled();
  } finally {
    deviceHub.endpoint = previous;
  }
});

it("keeps iOS boot tracking separate from AVD names when an emulator shuts down", async () => {
  const pixel = {
    id: "emulator-5554",
    name: original.udid,
    version: "Android 15",
    platform: "android",
    physical: false,
    booted: true,
  };
  fetch
    .mockResolvedValueOnce(Response.json({ simulators: [], emulators: [pixel], errors: [] }))
    .mockResolvedValueOnce(Response.json({ ok: true, errors: [] }));
  await call(api.shutDownHubDevice, {
    workspaceId: "one",
    platform: "android",
    identity: pixel.name,
  });
  expect(fetch.mock.lastCall![1].method).toBe("POST");
  expect(deviceHub.forgetBoot).not.toHaveBeenCalled();
});

it("rejects missing and invalid sources without issuing a command", async () => {
  await expect(create("one", "unknown")).rejects.toThrow("model");
  vi.mocked(listDevices).mockResolvedValue([{ ...original, deviceTypeIdentifier: undefined }]);
  await expect(create("one")).rejects.toThrow("model");
  expect(simctl).not.toHaveBeenCalled();
});

it.each(["cloud", "archived", "pending", "unknown"])(
  "refuses a %s workspace before asking Xcode",
  async (workspaceId) => {
    await expect(create(workspaceId)).rejects.toThrow("workspace on this Mac");
    expect(listDevices).not.toHaveBeenCalled();
    expect(simctl).not.toHaveBeenCalled();
  }
);

it("doesn’t reserve an existing UDID, retry a failed create, or poison a later explicit request", async () => {
  simctl
    .mockRejectedValueOnce(new Error("timed out"))
    .mockResolvedValueOnce({ stdout: original.udid, stderr: "" })
    .mockResolvedValueOnce({ stdout: "invalid", stderr: "" });
  await expect(create("one")).rejects.toThrow("couldn’t create");
  expect(simctl).toHaveBeenCalledOnce();
  await expect(create("one")).rejects.toThrow("new simulator ID");
  await expect(create("one")).rejects.toThrow("new simulator ID");
  expect(db.prepare("SELECT udid FROM workspace_simulators").all()).toEqual([]);
  expect(await create("one")).toMatchObject({ id: copyId, owner: { kind: "workspace" } });
});

it("creates from a supported pair, coalesces identical requests and reuses only that pair", async () => {
  const model = { deviceType: original.deviceTypeIdentifier, runtime: original.runtimeIdentifier };
  const groups = [
    {
      version: original.runtime,
      models: [{ ...model, family: "iPhone" as const, name: original.name }],
    },
  ];
  vi.mocked(simulatorInventory).mockResolvedValue({ devices: [], groups });
  expect(await call(api.simulatorModels)).toEqual(groups);
  const input = { workspaceId: "one", model };
  const op = api.createWorkspaceSimulator;
  expect(op.input.safeParse({ ...input, sourceId: original.udid }).success).toBe(false);
  expect(op.input.safeParse({ workspaceId: "one" }).success).toBe(false);
  for (const bad of [
    { ...input, model: { ...model, runtime: "wrong" } },
    { ...input, model: { ...model, deviceType: "other" } },
  ]) {
    await expect(call(op, bad as typeof input)).rejects.toThrow();
  }
  expect(simctl).not.toHaveBeenCalled();
  const slow = Promise.withResolvers<{ stdout: string; stderr: string }>();
  simctl.mockReturnValueOnce(slow.promise);
  const first = call(op, input);
  const same = call(op, input);
  await expect(create("one")).rejects.toThrow("Wait");
  slow.resolve({ stdout: copyId, stderr: "" });
  const device = await first;
  expect(device).toMatchObject({ name: original.name, version: original.runtime, id: copyId });
  expect(await same).toEqual(device);
  vi.mocked(simulatorInventory).mockResolvedValue({
    devices: [{ ...original, udid: copyId, state: "Shutdown" }],
    groups,
  });
  expect(await call(op, input)).toEqual(device);
  expect(simctl.mock.calls.map(([args]) => args)).toEqual([
    ["create", expect.stringMatching(/^iPhone 17 Pro \(Deus /), model.deviceType, model.runtime],
  ]);
});

it("allows a viewer during erase, retires input and serializes the next Start", async () => {
  await create("one");
  const target = { workspaceId: "one", udid: copyId.toLowerCase() };
  await expect(
    call(api.eraseWorkspaceSimulator, { ...target, workspaceId: "two" })
  ).rejects.toThrow("another workspace");
  vi.mocked(deviceHub.viewedSimulators).mockReturnValue(new Set([copyId]));
  vi.mocked(deviceSets).mockResolvedValue([
    [original.runtimeIdentifier, [{ ...original, udid: copyId }]],
  ]);
  fetch.mockImplementation((url: string) =>
    Response.json(
      url.endsWith("/api/devices") ? { simulators: [], emulators: [], errors: [] } : { ok: true }
    )
  );
  const erase = Promise.withResolvers<{ stdout: string; stderr: string }>();
  simctl.mockReturnValueOnce(erase.promise);
  const erasing = call(api.eraseWorkspaceSimulator, target);
  await vi.waitFor(() => expect(simctl.mock.lastCall?.[0]).toEqual(["erase", copyId]));
  expect(new URL(fetch.mock.lastCall![0]).pathname).toBe("/vendor/serve-sim/grid/api/shutdown");
  expect(JSON.parse(fetch.mock.lastCall![1].body)).toEqual({ udid: copyId });
  expect(deviceHub.forgetBoot).toHaveBeenCalledWith(copyId);
  vi.mocked(listDevices).mockResolvedValue([{ ...original, udid: copyId, state: "Shutdown" }]);
  const start = call(api.startHubDevice, {
    workspaceId: "one",
    identity: copyId.toLowerCase(),
    platform: "ios",
    boot: true,
  });
  await Promise.resolve();
  expect(fetch).toHaveBeenCalledOnce();
  erase.resolve({ stdout: "", stderr: "" });
  await Promise.all([start, erasing]);
  expect(simctl.mock.calls.map(([args]) => args[0])).toEqual(["create", "erase", "boot"]);
});

it("refuses erase and deletion during a hold, including a hold acquired during shutdown", async () => {
  await create("one");
  vi.mocked(agentHoldsSimulator).mockReturnValue(true);
  const erase = () => call(api.eraseWorkspaceSimulator, { workspaceId: "one", udid: copyId });
  await expect(erase()).rejects.toThrow("agent-device");
  await expect(call(api.deleteWorkspaceSimulators, { confirmed: [copyId] })).rejects.toThrow(
    "agent"
  );
  expect(agentHoldsSimulator).toHaveBeenCalledWith(copyId);
  expect(deviceSets).not.toHaveBeenCalled();
  vi.mocked(agentHoldsSimulator).mockReturnValue(false);
  vi.mocked(deviceSets).mockResolvedValue([
    [original.runtimeIdentifier, [{ ...original, udid: copyId }]],
  ]);
  fetch.mockImplementation(() => {
    vi.mocked(agentHoldsSimulator).mockReturnValue(true);
    return Response.json({ ok: true });
  });
  await expect(erase()).rejects.toThrow("agent-device");
  expect(fetch).toHaveBeenCalledOnce();
  expect(deviceHub.forgetBoot).toHaveBeenCalledWith(copyId);
  expect(simctl).toHaveBeenCalledOnce();
});

it("ends tracking after a hubless shutdown even when erase is cancelled before the write", async () => {
  await create("one");
  const previous = deviceHub.endpoint;
  deviceHub.endpoint = null;
  try {
    vi.mocked(deviceSets).mockResolvedValue([
      [original.runtimeIdentifier, [{ ...original, udid: copyId }]],
    ]);
    vi.mocked(shutDownSimulator).mockImplementationOnce(async () => {
      vi.mocked(agentHoldsSimulator).mockReturnValue(true);
      return { stdout: "", stderr: "" };
    });
    await expect(
      call(api.eraseWorkspaceSimulator, { workspaceId: "one", udid: copyId })
    ).rejects.toThrow("agent-device");
    expect(deviceHub.simulators.stopped).toHaveBeenCalledExactlyOnceWith(copyId);
    expect(simctl).toHaveBeenCalledOnce();
  } finally {
    deviceHub.endpoint = previous;
  }
});

it("does not dispatch create when quit starts during discovery", async () => {
  vi.resetModules();
  const { createWorkspaceSimulator, finishSimulatorCreations } =
    await import("../../../src/services/device-hub/workspace-simulators");
  const slow = Promise.withResolvers<(typeof original)[]>();
  vi.mocked(listDevices).mockReturnValueOnce(slow.promise);
  const creating = createWorkspaceSimulator({ workspaceId: "one", sourceId: original.udid });
  expect(listDevices).toHaveBeenCalledOnce();
  const closing = finishSimulatorCreations();
  slow.resolve([original]);
  await expect(creating).rejects.toThrow("quitting");
  await closing;
  expect(simctl).not.toHaveBeenCalled();
});

it.each(["finished", "hung"])(
  "keeps the database open for a %s creation within the quit budget",
  async (result) => {
    // A real quit closes admission for the rest of the process. Give it its own module instance.
    vi.resetModules();
    const { createWorkspaceSimulator } =
      await import("../../../src/services/device-hub/workspace-simulators");
    const { DeviceHub } = await import("../../../src/services/device-hub/manager");
    const hub = new DeviceHub({ directory: "/fixture", changed: vi.fn(), setupChanged: vi.fn() });
    const slow = Promise.withResolvers<{ stdout: string; stderr: string }>();
    const input = { workspaceId: "one", sourceId: original.udid };
    simctl.mockReturnValueOnce(slow.promise);
    const creating = createWorkspaceSimulator(input);
    await vi.waitFor(() => expect(simctl).toHaveBeenCalledOnce());
    vi.useFakeTimers();
    try {
      const closed = vi.fn(() => workspaceSimulators().udids);
      const quitting = hub.shutdown().then(closed);
      await vi.advanceTimersByTimeAsync(10);
      expect(closed).not.toHaveBeenCalled();
      expect(() => createWorkspaceSimulator({ ...input, workspaceId: "two" })).toThrow(/quitting/);
      if (result === "hung") {
        await vi.advanceTimersByTimeAsync(20_000);
        expect(closed).toHaveBeenCalledOnce();
      }
      slow.resolve({ stdout: copyId, stderr: "" });
      await creating;
      expect(await quitting).toEqual(result === "finished" ? [copyId] : []);
    } finally {
      vi.useRealTimers();
    }
  }
);
