import { tmpdir } from "node:os";
import { join } from "node:path";
import { deviceHubStatus, simulatorPower } from "@shared/api/device-hub";
import type { DeviceSupport } from "@shared/types/device-hub";
import { canonicalDatabaseFile, getDatabase } from "../../lib/database";
import { invalidate } from "../query-engine";
import { publish } from "../streams";
import { DeviceHub } from "./manager";
import { simulatorIdsFor } from "./workspace-simulators";
import { simulatorId } from "./simctl";
import { agentDeviceVersion, deviceToolchains, hubVersion, liveViewSupport } from "./support";

export const deviceHub = new DeviceHub({
  get directory() {
    const database = canonicalDatabaseFile();
    return database === ":memory:"
      ? join(tmpdir(), `deus-memory-${process.pid}.device-hub`)
      : database + ".device-hub";
  },
  setupChanged: () => invalidate(["deviceSetup"]),
  changed: (status, scope) => publish(deviceHubStatus, scope, status),
  powerChanged: (workspaceId, deviceId, booted) => {
    if (!booted) deviceHub.simulators.stopped(deviceId);
    else if (
      simulatorIdsFor([workspaceId]).some((id) => id.toUpperCase() === deviceId.toUpperCase())
    )
      deviceHub.simulators.started(deviceId);
    publish(simulatorPower, { workspaceId, deviceId }, { deviceId, booted });
  },
});

export function agentDeviceFor(sessionId: string) {
  // Prefer a live view. Otherwise name the newest copy without starting Xcode on every turn.
  const row = getDatabase()
    .prepare<[string], { workspace_id: string; udid: string | null }>(
      `SELECT s.workspace_id, d.udid FROM sessions s
       LEFT JOIN workspace_simulators d ON d.workspace_id = s.workspace_id
       WHERE s.id = ? ORDER BY d.rowid DESC LIMIT 1`
    )
    .get(sessionId);
  if (!row?.workspace_id) return { session: sessionId, target: null };
  const fallback =
    row.udid && simulatorId.test(row.udid)
      ? ({ platform: "ios", id: row.udid, displayed: false } as const)
      : null;
  return {
    session: row.workspace_id,
    target: deviceHub.displayedDevice(row.workspace_id) ?? fallback,
  };
}

export async function deviceSupport(remote: boolean): Promise<DeviceSupport> {
  if (remote) return { liveView: "remote" };
  const { installer, xcode, androidSdk } = await deviceToolchains();
  const liveView = liveViewSupport(process.platform, process.arch, installer);
  return { liveView, xcode, android: androidSdk !== null, hubVersion, agentDeviceVersion };
}
