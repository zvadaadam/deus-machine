import fs from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "@shared/api";
import { SCHEMA_SQL } from "@shared/schema";
import devices from "../../../src/api/device-hub";
import repos from "../../../src/api/repos";
import workspaces from "../../../src/api/workspaces";
import { deviceHub } from "../../../src/services/device-hub";
import { openDevice } from "../../../src/services/device-hub/open-device";
import * as support from "../../../src/services/device-hub/support";
import { requireLocalWorkspace } from "../../../src/services/device-hub/workspace-simulators";
import { operations } from "../../helpers";

let db: Database.Database;
let home: string;
const invalidate = vi.hoisted(() => vi.fn());
vi.mock("../../../src/lib/database", () => ({
  getDatabase: () => db,
  canonicalDatabaseFile: () => ":memory:",
}));
// Even a late child after test teardown can only reach the journey's stand-in.
vi.mock("../../../src/services/device-hub/xcode-env", () => ({
  simulatorEnv: () => ({ PATH: home, DEVICE_TAB_SIMULATORS: home }),
}));
vi.mock("../../../src/services/query-engine", () => ({ invalidate }));
vi.mock("../../../src/services/agent", () => ({ closeBrowserSession: vi.fn() }));
const call = operations([...devices, ...repos, ...workspaces]);
const copy = "00000000-0000-4000-8000-000000000001";
const personal = "00000000-0000-4000-8000-000000000002";
const file = (id: string) => join(home, id + ".json");
const state = (id: string) => JSON.parse(fs.readFileSync(file(id), "utf8")).state;
const settled = () =>
  vi.waitFor(
    async () => {
      expect(await call(api.workspaceSimulators)).toEqual({
        udids: [],
        pending: 0,
        deleting: false,
      });
    },
    { timeout: 5000 }
  );

beforeEach(() => {
  home = fs.mkdtempSync(join(tmpdir(), "deus-sim-"));
  const standIn = new URL("../../../../../test/e2e/device-tab/xcrun.mjs", import.meta.url);
  fs.symlinkSync(fileURLToPath(standIn), join(home, "xcrun"));
  fs.symlinkSync(process.execPath, join(home, "node"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("AGENT_DEVICE_STATE_DIR", join(home, "agent-device"));
  vi.stubEnv("AGENT_DEVICE_CLAIMS_DIR", join(home, "claims"));
  expect(homedir()).toBe(home);
  for (const udid of [copy, personal]) {
    const name = udid === copy ? "Renamed" : "iPhone (Deus abcdef01)";
    fs.writeFileSync(
      file(udid),
      JSON.stringify({
        udid,
        name,
        state: "Booted",
        isAvailable: true,
        runtime: "com.apple.CoreSimulator.SimRuntime.iOS-27-0",
      })
    );
  }
  db = new Database(":memory:");
  db.exec(SCHEMA_SQL);
  db.prepare("INSERT INTO repositories (id,name,root_path) VALUES ('r','App',?)").run(home);
  db.exec(`INSERT INTO workspaces (id,repository_id,slug,state) VALUES ('w','r','one','ready');
    INSERT INTO workspace_simulators VALUES ('${copy}', 'w');`);
  invalidate.mockClear();
});
afterEach(() => {
  vi.unstubAllEnvs();
  db.close();
  fs.rmSync(home, { recursive: true, force: true });
});

it("keeps the copy through archive and restore, then removes it with its project", async () => {
  fs.mkdirSync(join(home, ".deus", "one"), { recursive: true });
  db.exec(`INSERT INTO sessions (id,workspace_id) VALUES ('chat','w');
    UPDATE workspaces SET current_session_id = 'chat';`);
  await call(api.archiveWorkspace, { workspaceId: "w" });
  await vi.waitFor(() => expect(state(copy)).toBe("Shutdown"), { timeout: 5000 });
  expect(state(personal)).toBe("Booted");
  await call(api.updateWorkspace, { workspaceId: "w", state: "ready" });
  requireLocalWorkspace("w");
  expect((await call(api.workspaceSimulators)).udids).toEqual([copy]);
  await call(api.archiveRepoWorkspaces, { repoId: "r", workspaceIds: ["w"] });
  const confirmed = await call(api.repoRemoval, { repoId: "r" });
  if (confirmed.step !== "remove") throw new Error("Expected an archived project");
  await call(api.removeRepo, { repoId: "r", confirmed });
  await settled();
  expect(fs.existsSync(file(copy))).toBe(false);
  expect(state(personal)).toBe("Booted");
  expect(invalidate).toHaveBeenCalledWith(["workspaceSimulators"]);
});

it("removes a failed start's booted simulator after the workspace delete commits", async () => {
  db.exec("UPDATE workspaces SET state = 'error'");
  await call(api.deleteWorkspace, { workspaceId: "w" });
  expect(db.prepare("SELECT workspace_id FROM workspace_simulators").get()).toEqual({
    workspace_id: null,
  });
  await settled();
  expect(fs.existsSync(file(copy))).toBe(false);
  expect(state(personal)).toBe("Booted");
});

it("measures and deletes only recorded copies, including an earlier pending removal", async () => {
  const dir = join(home, "Library/Developer/CoreSimulator/Devices", copy);
  expect(await call(api.workspaceSimulatorBytes)).toBeNull();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dir, "data"), "apps");
  const bytes = await call(api.workspaceSimulatorBytes);
  expect(bytes).toBeGreaterThan(0);
  db.exec("INSERT INTO workspace_simulators VALUES ('00000000-0000-4000-8000-000000000003', NULL)");
  expect(await call(api.workspaceSimulatorBytes)).toBe(bytes);
  const { udids } = await call(api.workspaceSimulators);
  await call(api.deleteWorkspaceSimulators, { confirmed: udids });
  await settled();
  expect(fs.existsSync(file(copy))).toBe(false);
  expect(state(personal)).toBe("Booted");
  expect(await call(api.workspaceSimulatorBytes)).toBe(0);
});

it("forgets a missing folder on a size read only when the device set is readable", async () => {
  const root = join(home, "Library/Developer/CoreSimulator/Devices");
  db.exec("INSERT INTO sessions(id,workspace_id) VALUES('chat','w')");
  const { agentDeviceFor } = await import("../../../src/services/device-hub");
  await call(api.workspaceSimulatorBytes);
  expect(agentDeviceFor("chat").target?.id).toBe(copy);
  fs.mkdirSync(root, { recursive: true });
  invalidate.mockClear();
  expect(await call(api.workspaceSimulatorBytes)).toBe(0);
  expect(invalidate).toHaveBeenCalledWith(["workspaceSimulators"]);
  expect((await call(api.workspaceSimulators)).udids).toEqual([]);
  expect(agentDeviceFor("chat").target).toBeNull();
});

it("prunes missing folders of any owner and keeps a copy missing only from Xcode's list", async () => {
  const root = join(home, "Library/Developer/CoreSimulator/Devices");
  fs.mkdirSync(join(root, copy), { recursive: true });
  fs.rmSync(file(copy));
  db.exec(`INSERT INTO workspace_simulators VALUES ('${personal}', 'w'),('00000000-0000-4000-8000-000000000003', NULL);
 UPDATE workspace_simulators SET workspace_id=NULL WHERE udid='${copy}';`);
  const { pruneWorkspaceSimulators } =
    await import("../../../src/services/device-hub/simulator-cleanup");
  pruneWorkspaceSimulators();
  await vi.waitFor(async () =>
    expect(await call(api.workspaceSimulators)).toEqual({
      udids: [copy],
      pending: 1,
      deleting: false,
    })
  );
  expect(state(personal)).toBe("Booted");
  expect(invalidate).toHaveBeenCalledWith(["workspaceSimulators"]);
});

it("erases only an owned copy, preserves its row and finishes shut down even without a hub", async () => {
  const request = { workspaceId: "w", udid: copy };
  await expect(call(api.eraseWorkspaceSimulator, { ...request, udid: "all" })).rejects.toThrow(
    "simulator ID is invalid"
  );
  for (const udid of [personal, "00000000-0000-4000-8000-000000000003"])
    await expect(call(api.eraseWorkspaceSimulator, { ...request, udid })).rejects.toThrow("own");
  db.exec("INSERT INTO sessions(id,workspace_id,status) VALUES('chat','w','working')");
  await expect(call(api.eraseWorkspaceSimulator, request)).rejects.toThrow("chat");
  expect(state(copy)).toBe("Booted");
  db.exec("UPDATE sessions SET status='idle'");
  await call(api.eraseWorkspaceSimulator, request);
  expect(JSON.parse(fs.readFileSync(file(copy), "utf8"))).toMatchObject({
    state: "Shutdown",
    erases: 1,
  });
  expect(state(personal)).toBe("Booted");
  expect((await call(api.workspaceSimulators)).udids).toEqual([copy]);
  await call(api.eraseWorkspaceSimulator, request);
  expect(JSON.parse(fs.readFileSync(file(copy), "utf8")).erases).toBe(2);
});

it("creates and boots a model with the stand-in Xcode, idles it, then reopens the same copy", async () => {
  vi.spyOn(support, "hasSimulatorToolchain").mockResolvedValue(true);
  vi.stubEnv("DEUS_SIMULATOR_IDLE_MS", "200");
  db.exec(
    "DELETE FROM workspace_simulators; INSERT INTO sessions(id, workspace_id) VALUES('chat','w')"
  );
  const first = await openDevice("chat", "ipad air 11-inch (m4)");
  const { udids } = await call(api.workspaceSimulators);
  expect(udids).toHaveLength(1);
  const [id] = udids;
  try {
    expect(first).toContain("nothing installed");
    expect(first).toContain("--udid " + id);
    expect(state(id)).toBe("Booted");
    await vi.waitFor(() => expect(state(id)).toBe("Shutdown"), { timeout: 5000 });
    expect(state(personal)).toBe("Booted");
    expect(state(copy)).toBe("Booted");
    const again = await openDevice("chat");
    expect(again).toContain("--udid " + id);
    expect(again).not.toContain("nothing installed");
    expect(state(id)).toBe("Booted");
  } finally {
    deviceHub.simulators.stopped(id);
  }
});
