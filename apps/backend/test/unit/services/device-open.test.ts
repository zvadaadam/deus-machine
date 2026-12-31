import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { showDevice } from "@shared/api/device-hub";
import { deviceFlags, openedDeviceLabel } from "@shared/types/device-hub";
import { SCHEMA_SQL } from "@shared/schema";
import { deviceHub } from "../../../src/services/device-hub";
import { openDevice } from "../../../src/services/device-hub/open-device";
import { deviceSets, simulatorInventory, simctl } from "../../../src/services/device-hub/simctl";
import { hasSimulatorToolchain } from "../../../src/services/device-hub/support";
import { dropConnection, subscribe } from "../../../src/services/streams";
import { sendFrame } from "../../../src/services/ws.service";
import "../../../src/api/device-hub";

let db: Database.Database;
vi.mock("../../../src/lib/database", () => ({ getDatabase: () => db }));
vi.mock("../../../src/services/device-use", () => ({ agentHoldsSimulator: () => false }));
vi.mock("../../../src/services/ws.service", () => ({
  getConnection: () => ({ caller: { kind: "window" } }),
  sendFrame: vi.fn(),
}));
vi.mock("../../../src/services/device-hub/support", () => ({
  hasSimulatorToolchain: vi.fn(),
  deviceToolchains: async () => ({ androidSdk: null }),
}));
vi.mock("../../../src/services/device-hub/simctl", async (original) => ({
  ...(await original<typeof import("../../../src/services/device-hub/simctl")>()),
  deviceSets: vi.fn(),
  simulatorInventory: vi.fn(),
  listDevices: vi.fn(async () => []),
  simctl: vi.fn(),
}));
const id = "00000000-0000-4000-8000-000000000001";
const older = id.slice(0, -1) + "2";
const other = id.slice(0, -1) + "3";
const phone = {
  name: "iPhone 18 Pro",
  family: "iPhone",
  runtime: "new",
  deviceType: "phone",
} as const;
const pad = {
  name: "iPad Air 11-inch (M4)",
  family: "iPad",
  runtime: "specific",
  deviceType: "pad",
} as const;
const groups = [
  { version: "iOS 27.2", models: [pad, phone] },
  { version: "iOS 27.0", models: [{ ...phone, runtime: "old" }] },
];
const sim = (udid: string, deviceTypeIdentifier = "phone", runtimeIdentifier = "new") => ({
  udid,
  name: "Renamed",
  state: "Shutdown",
  runtimeIdentifier,
  deviceTypeIdentifier,
  isAvailable: true,
  runtime: runtimeIdentifier === "old" ? "iOS 27.0" : "iOS 27.2",
});
const commands = () => vi.mocked(simctl).mock.calls.map(([args]) => args);
beforeEach(() => {
  vi.resetAllMocks();
  db = new Database(":memory:");
  db.exec(SCHEMA_SQL);
  db.exec(`INSERT INTO repositories(id,name,root_path) VALUES('r','Test','/tmp');
 INSERT INTO workspaces(id,repository_id,slug,state) VALUES('w','r','shop','ready'),('other','r','etc','ready');
 INSERT INTO sessions(id,workspace_id) VALUES('chat','w');
 INSERT INTO workspace_simulators VALUES('${other}','other');`);
  vi.spyOn(deviceHub, "displayedDevice").mockReturnValue(null);
  vi.mocked(hasSimulatorToolchain).mockResolvedValue(true);
  vi.mocked(simulatorInventory).mockResolvedValue({ devices: [sim(other)], groups });
  vi.mocked(deviceSets).mockResolvedValue([["new", [sim(id), sim(older), sim(other)]]]);
  vi.mocked(simctl).mockResolvedValue({ stdout: id, stderr: "" });
  subscribe("viewer", "open", showDevice, { workspaceId: "w" });
  subscribe("elsewhere", "other", showDevice, { workspaceId: "other" });
  vi.mocked(sendFrame).mockClear();
});
afterEach(() => {
  dropConnection("viewer");
  dropConnection("elsewhere");
  dropConnection("late");
  deviceHub.endpoint = null;
  for (const copy of [id, older, other]) deviceHub.simulators.stopped(copy);
  db.close();
  vi.unstubAllGlobals();
});

it("tracks power events for the owning workspace regardless of UDID case", () => {
  const first = id.slice(0, -1) + "A";
  const second = id.slice(0, -1) + "b";
  db.prepare("INSERT INTO workspace_simulators VALUES(?, 'w'), (?, 'w')").run(first, second);
  const started = vi.spyOn(deviceHub.simulators, "started").mockImplementation(() => {});
  try {
    const power = deviceHub["options"].powerChanged!;
    power("other", first.toLowerCase(), true);
    expect(started).not.toHaveBeenCalled();
    power("w", first.toLowerCase(), true);
    power("w", second.toUpperCase(), true);
    expect(started.mock.calls.map(([id]) => id.toUpperCase())).toEqual([
      first,
      second.toUpperCase(),
    ]);
  } finally {
    started.mockRestore();
  }
});

it("makes the first iPhone on the newest iOS and shows it only to current viewers of this workspace", async () => {
  const answer = await openDevice("chat");
  expect(commands()).toEqual([
    ["create", expect.stringMatching(/^iPhone 18 Pro /), "phone", "new"],
    ["boot", id],
  ]);
  expect(openedDeviceLabel(answer)).toBe("iPhone 18 Pro (iOS 27.2)");
  expect(answer).toContain("nothing installed");
  expect(answer).toContain("only if this chat opened it and has finished with it");
  expect(answer).toContain("If another chat is using it, wait or tell the person.");
  expect(answer).toContain("--platform ios --udid " + id);
  expect(
    db.prepare("SELECT workspace_id FROM workspace_simulators WHERE udid=?").pluck().get(id)
  ).toBe("w");
  expect(sendFrame).toHaveBeenCalledExactlyOnceWith(
    "viewer",
    expect.objectContaining({ type: "q:event", data: { platform: "ios", id } })
  );
  subscribe("late", "open", showDevice, { workspaceId: "w" });
  expect(vi.mocked(sendFrame).mock.calls.filter(([, f]) => f.type === "q:event")).toHaveLength(1);
});

it.each([phone, pad])(
  "matches $name case-insensitively on the newest compatible runtime",
  async (model) => {
    vi.mocked(deviceHub.displayedDevice).mockReturnValue({
      platform: "android",
      id: "emulator-5554",
    });
    const answer = await openDevice("chat", model.name.toUpperCase());
    expect(openedDeviceLabel(answer)).toBe(`${model.name} (iOS 27.2)`);
    expect(commands()[0]).toEqual(["create", expect.any(String), model.deviceType, model.runtime]);
  }
);

it("reuses the newest recorded live copy, or an older matching model even after a rename", async () => {
  db.exec(
    `INSERT INTO workspace_simulators VALUES('${older}','w'),('${id}','w'),('00000000-0000-4000-8000-000000000099','w')`
  );
  const devices = [sim(older, "phone", "old"), sim(id, "pad", "specific")];
  vi.mocked(simulatorInventory).mockResolvedValue({ devices, groups });
  vi.mocked(deviceSets).mockResolvedValue([
    ["ios", [{ ...devices[0], state: "Booted" }, devices[1]]],
  ]);
  expect(await openDevice("chat")).toContain("--udid " + id);
  const answer = await openDevice("chat", phone.name);
  expect(answer).toContain("--udid " + older);
  expect(answer).toContain("iOS 27.0");
  expect(answer).not.toContain("nothing installed");
  expect(commands()).toEqual([["boot", id]]);
});

it.each(["switch", "cancel", "archive"])(
  "checks the screen again after discovery on %s",
  async (event) => {
    const stop = new AbortController();
    const show = vi.mocked(deviceHub.displayedDevice);
    show.mockReturnValue({ platform: "ios", id });
    deviceHub.endpoint = { origin: "http://localhost:1234", token: "token" };
    const slow = Promise.withResolvers<Response>();
    const row = {
      platform: "ios",
      id,
      name: "First",
      version: "iOS 27.2",
      physical: false,
      booted: true,
    };
    const reply = (simulators: (typeof row)[]) =>
      Response.json({ simulators, emulators: [], errors: [] });
    const inventory = vi
      .fn()
      .mockReturnValueOnce(slow.promise)
      .mockResolvedValueOnce(reply([{ ...row, id: older, name: "QA (blue). London" }]));
    vi.stubGlobal("fetch", inventory);
    const opening = openDevice("chat", undefined, stop.signal);
    if (event === "switch") show.mockReturnValue({ platform: "ios", id: older });
    if (event === "cancel") stop.abort();
    if (event === "archive") db.exec("UPDATE workspaces SET state='archived'");
    slow.resolve(reply([row]));
    if (event === "switch") {
      const result = await opening;
      expect(result.split("\n")[0]).toBe("QA (blue). London (iOS 27.2)");
      expect(openedDeviceLabel(result)).toBe("QA (blue). London (iOS 27.2)");
      expect(result).toContain("--udid " + older);
      expect(inventory).toHaveBeenCalledTimes(2);
    } else await expect(opening).rejects.toThrow();
    expect(commands()).toEqual([]);
  }
);

it.each(["ios", "android"] as const)(
  "returns a displayed %s target without creating, booting or switching",
  async (platform) => {
    const ios = platform === "ios";
    vi.mocked(hasSimulatorToolchain).mockResolvedValue(ios);
    const serial = ios ? id : "emulator-5554";
    vi.mocked(deviceHub.displayedDevice).mockReturnValue({ platform, id: serial });
    deviceHub.endpoint = { origin: "http://localhost:1234", token: "token" };
    const device = {
      platform,
      id: serial,
      name: ios ? "iPhone 17" : "Pixel",
      physical: false,
      booted: true,
      version: ios ? "iOS 27.2" : "Android 16",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          simulators: ios ? [device] : [],
          emulators: ios ? [] : [device],
          errors: [],
        })
      )
    );
    const answer = await openDevice("chat");
    expect(openedDeviceLabel(answer)).toBe(`${device.name} (${device.version})`);
    const flags = deviceFlags(device);
    expect(flags).toBe(
      ios ? "--platform ios --udid " + id : "--platform android --serial emulator-5554"
    );
    expect(answer).toContain(flags);
    expect(commands()).toEqual([]);
    expect(sendFrame).not.toHaveBeenCalled();
  }
);

it("lists real choices on a miss and refuses absent Xcode or a non-local chat before creating", async () => {
  await expect(openDevice("chat", "imaginary")).rejects.toThrow(/iPad Air.*iPhone 18 Pro/);
  vi.mocked(hasSimulatorToolchain).mockResolvedValue(false);
  await expect(openDevice("chat")).rejects.toThrow("Xcode");
  db.exec("UPDATE workspaces SET state='archived'");
  await expect(openDevice("chat")).rejects.toThrow("ready workspace");
  await expect(openDevice("gone")).rejects.toThrow("workspace");
  expect(commands()).toEqual([]);
  expect(sendFrame).not.toHaveBeenCalled();
});

it("keeps a cloud session out of Xcode even if the workspace is local", async () => {
  db.exec("UPDATE sessions SET provider_session_id='remote'");
  await expect(openDevice("chat")).rejects.toThrow("local workspace");
  expect(hasSimulatorToolchain).not.toHaveBeenCalled();
});

it("records a creation that outlives the turn without booting it or showing it", async () => {
  const stop = new AbortController();
  vi.mocked(simctl).mockImplementationOnce(async () => {
    stop.abort();
    return { stdout: id, stderr: "" };
  });
  await expect(openDevice("chat", undefined, stop.signal)).rejects.toThrow();
  expect(commands().map((c) => c[0])).toEqual(["create"]);
  expect(sendFrame).not.toHaveBeenCalled();
  expect(
    db.prepare("SELECT workspace_id FROM workspace_simulators WHERE udid=?").pluck().get(id)
  ).toBe("w");
});

it("refuses the agent at capacity without booting or telling the pane to switch", async () => {
  const third = id.slice(0, -1) + "4";
  db.exec(`INSERT INTO workspace_simulators VALUES('${older}','other'), ('${third}','other'), ('${id}','w');
    INSERT INTO sessions(id,workspace_id,status) VALUES ('busy','other','working')`);
  vi.mocked(simulatorInventory).mockResolvedValue({ devices: [sim(id)], groups });
  const running = [older, other, third].map((udid) => ({ ...sim(udid), state: "Booted" }));
  vi.mocked(deviceSets).mockResolvedValue([["new", [sim(id), ...running]]]);
  try {
    await expect(openDevice("chat")).rejects.toThrow(/in use in etc/);
    expect(commands()).toEqual([]);
    expect(sendFrame).not.toHaveBeenCalled();
  } finally {
    deviceHub.simulators.stopped(third);
  }
});
