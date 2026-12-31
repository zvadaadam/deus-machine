import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@shared/api/device-controls";
import { SCHEMA_SQL } from "@shared/schema";
import handlers from "../../../src/api/device-controls";
import { followDeviceUse } from "../../../src/services/device-use";
import { subscribe } from "../../../src/services/streams";
import { operations } from "../../helpers";

const { simctl, execFile, caller, developer } = vi.hoisted(() => ({
  simctl: vi.fn(),
  execFile: vi.fn(),
  caller: { kind: "window" },
  developer: { DEVELOPER_DIR: undefined as string | undefined },
}));
let db: Database.Database;
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFile,
}));
vi.mock("../../../src/lib/database", () => ({ getDatabase: () => db, DB_PATH: ":memory:" }));
vi.mock("../../../src/services/ws.service", () => ({
  getConnection: () => ({ caller }),
  sendFrame: vi.fn(),
}));
vi.mock("../../../src/services/device-hub", () => ({
  deviceHub: { endpoint: { origin: "http://127.0.0.1:4000", token: "test-token" } },
}));
vi.mock("../../../src/services/device-hub/simctl", async (original) => ({
  ...(await original<typeof import("../../../src/services/device-hub/simctl")>()),
  simctl,
}));
vi.mock("../../../src/services/device-use", () => ({
  followDeviceUse: vi.fn(),
  deviceUseNow: vi.fn(),
}));
vi.mock("../../../src/services/device-hub/xcode-env", () => ({ simulatorEnv: () => developer }));

const call = operations(handlers);
const udid = "00000000-0000-4000-8000-00000000000A";
const theirs = "00000000-0000-4000-8000-00000000000B";
const phone = { workspaceId: "shop", platform: "ios", identity: udid } as const;
const pixel = { workspaceId: "shop", platform: "android", identity: "Pixel" } as const;
const fetch = vi.fn();
const replies = (...values: object[]) =>
  values.forEach((value) => fetch.mockResolvedValueOnce(new Response(JSON.stringify(value))));

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", fetch);
  simctl.mockResolvedValue({ stdout: "" });
  execFile.mockImplementation((_file, _args, _options, done) => done(null, { stdout: "" }));
  caller.kind = "window";
  db = new Database(":memory:");
  db.exec(SCHEMA_SQL);
  db.exec(`INSERT INTO repositories (id, name, root_path) VALUES ('r', 'App', '/fixture');
    INSERT INTO workspaces (id, repository_id, slug, state) VALUES
      ('shop', 'r', 'shop', 'ready'), ('tides', 'r', 'tides', 'ready');
    INSERT INTO workspace_simulators (udid, workspace_id) VALUES ('${theirs}', 'tides');`);
});
afterEach(() => {
  db.close();
  vi.unstubAllGlobals();
});

describe("the look of a simulator", () => {
  it.each([
    ["light", "large", { dark: false, text: "standard" }],
    ["dark", "extra-extra-extra-large", { dark: true, text: "large" }],
    ["dark", "accessibility-extra-extra-extra-large", { dark: true, text: "largest" }],
    ["unsupported", "small", { dark: false, text: null }],
  ])("reads %s and %s", async (appearance, size, look) => {
    simctl.mockImplementation(async ([, , option]) => ({
      stdout: (option === "appearance" ? appearance : size) + "\n",
    }));
    expect(await call(api.deviceLook, phone)).toEqual(look);
  });

  it("changes only what was asked", async () => {
    await call(api.setDeviceLook, { ...phone, dark: true });
    await call(api.setDeviceLook, { ...phone, text: "largest" });
    expect(simctl.mock.calls.map(([args]) => args)).toEqual([
      ["ui", udid, "appearance", "dark"],
      ["ui", udid, "content_size", "accessibility-extra-extra-extra-large"],
    ]);
  });

  it("says in plain words that the simulator did not answer, and keeps Xcode's own", async () => {
    simctl.mockRejectedValue(new Error("Unable to lookup in current state: Shutdown"));
    await expect(call(api.deviceLook, phone)).rejects.toMatchObject({
      message: "The simulator did not answer.",
      details: "Unable to lookup in current state: Shutdown",
    });
  });
});

describe("the look of an emulator", () => {
  /** The emulators that run, each under the next serial. */
  const running = (...names: string[]) => ({
    simulators: [],
    emulators: names.map((name, i) => ({
      id: `emulator-${5554 + 2 * i}`,
      name,
      version: "Android 17",
      platform: "android",
      booted: true,
      physical: false,
    })),
    errors: [],
  });
  const asked = () => fetch.mock.calls.map(([url, { method, body }]) => [url, method, body]);
  const inventory = ["http://127.0.0.1:4000/api/devices", "GET", undefined];
  const setting = (name: string, serial: string) =>
    `http://127.0.0.1:4000/vendor/serve-emu/api/${name}?device=${serial}`;

  it("is that of the emulator with this name, whichever has its old serial", async () => {
    replies(running("Pixel"), { ok: true, night: "yes" }, { ok: true, fontScale: { scale: 1.15 } });
    expect(await call(api.deviceLook, pixel)).toEqual({ dark: true, text: "large" });
    const [first, second] = ["emulator-5554", "emulator-5556"];
    expect(asked()).toEqual([
      inventory,
      [setting("uimode", first), "GET", undefined],
      [setting("font-scale", first), "GET", undefined],
    ]);

    fetch.mockClear();
    replies(running("Tablet", "Pixel"), { ok: true }, { ok: true });
    await call(api.setDeviceLook, { ...pixel, dark: false, text: "standard" });
    expect(asked()).toEqual([
      inventory,
      [setting("uimode", second), "POST", '{"night":"no"}'],
      [setting("font-scale", second), "POST", '{"scale":1}'],
    ]);
  });

  it("stays as it is when only another emulator runs", async () => {
    replies(running("Tablet"));
    await expect(call(api.setDeviceLook, { ...pixel, dark: true })).rejects.toThrow(
      "This device is no longer available."
    );
    expect(asked()).toEqual([inventory]);
  });

  it("does not take a refusal for an answer", async () => {
    replies(running("Pixel"), { ok: false, error: "adb: device offline" }, { ok: true });
    await expect(call(api.deviceLook, pixel)).rejects.toThrow("The emulator did not answer.");
  });
});

describe("Xcode's own window", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "deus-xcode-"));
    developer.DEVELOPER_DIR = join(root, "Developer");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const open = () => call(api.openSimulator, { workspaceId: "shop", deviceId: udid });
  const opened = () => execFile.mock.calls.map(([file, args]) => [file, ...args]);

  it("is Device Hub since Xcode 27, and was Simulator before", async () => {
    await open();
    const simulator = join(root, "Developer/Applications/Simulator.app");
    const hub = join(root, "Applications/DeviceHub.app");
    mkdirSync(hub, { recursive: true });
    await open();
    expect(opened()).toEqual([
      ["/usr/bin/open", "-a", simulator, "--args", "-CurrentDeviceUDID", udid],
      ["/usr/bin/open", "-a", hub, `devices://device/open?id=${udid}`],
    ]);
  });

  it("is found through the chosen Xcode, and a failure is said in plain words", async () => {
    developer.DEVELOPER_DIR = undefined;
    execFile.mockImplementation((file, _args, _options, done) =>
      file === "/usr/bin/xcode-select"
        ? done(null, { stdout: join(root, "Chosen") + "\n" })
        : done(new Error("Unable to find application"))
    );
    await expect(open()).rejects.toMatchObject({
      message: "Xcode could not open its simulator window.",
      details: "Unable to find application",
    });
    expect(opened()[1][2]).toBe(join(root, "Chosen/Applications/Simulator.app"));
  });
});

describe("who may ask", () => {
  it.each([
    ["booted", "simulator ID is invalid"],
    [theirs, "belongs to another workspace"],
    [theirs.toLowerCase(), "belongs to another workspace"],
  ])("refuses controls and activity for %s before reaching Xcode", async (identity, reason) => {
    const device = { ...phone, identity };
    const target = { workspaceId: phone.workspaceId, deviceId: identity };
    await expect.soft(call(api.deviceLook, device)).rejects.toThrow(reason);
    await expect.soft(call(api.setDeviceLook, { ...device, dark: true })).rejects.toThrow(reason);
    await expect.soft(call(api.openSimulator, target)).rejects.toThrow(reason);
    expect
      .soft(() => subscribe("window", "use", api.deviceUse, { ...target, platform: "ios" }))
      .toThrow(reason);
    expect(simctl).not.toHaveBeenCalled();
    expect(execFile).not.toHaveBeenCalled();
    expect(followDeviceUse).not.toHaveBeenCalled();
  });

  it("requires a ready workspace", async () => {
    await expect(call(api.deviceLook, { ...phone, workspaceId: "gone" })).rejects.toThrow(
      "Open a ready workspace"
    );
    expect(simctl).not.toHaveBeenCalled();
    expect(execFile).not.toHaveBeenCalled();
  });

  it("no paired phone or browser does", async () => {
    caller.kind = "relay-device";
    const remote = operations(handlers, { kind: "relay-device", deviceId: "phone" });
    await expect(remote(api.deviceLook, phone)).rejects.toThrow("on this computer");
    await expect(remote(api.setDeviceLook, { ...phone, dark: true })).rejects.toThrow(
      "on this computer"
    );
    await expect(
      remote(api.openSimulator, { workspaceId: "shop", deviceId: udid })
    ).rejects.toThrow("on this computer");
    const use = { workspaceId: "shop", platform: "ios", deviceId: udid };
    expect(() => subscribe("phone", "use", api.deviceUse, use)).toThrow("on this computer");
  });
});
