// System wake recovery for Remote Access & Deus Cloud sessions.
// On `powerMonitor.on("resume")`, refreshes the Deus Cloud session if nearing
// or past expiry, pushes updated credentials if changed, and asks the local
// backend to probe its active relay tunnel right away instead of waiting on a
// zombie TCP socket.

import { powerMonitor } from "electron";
import { refreshDeusCloudSession } from "./deus-cloud-auth";
import {
  hasUnpushedSessionToken,
  probeBackendRelay,
  pushCloudCredentialsToBackend,
} from "./deus-cloud-provision";
import { logMainProcess } from "./startup-diagnostics";

let listening = false;
let recoveryInFlight: Promise<void> | null = null;

/** Run one deduplicated wake recovery cycle (auth refresh -> credential push if needed -> relay probe). */
export async function handleSystemResume(): Promise<void> {
  if (recoveryInFlight) return recoveryInFlight;
  const run = (async () => {
    try {
      logMainProcess("[wake] System resumed — verifying cloud auth and relay tunnel");
      const { token, refreshed } = await refreshDeusCloudSession();
      if (!refreshed && token && hasUnpushedSessionToken(token)) {
        await pushCloudCredentialsToBackend();
      }
      await probeBackendRelay();
    } catch (error) {
      logMainProcess(
        `[wake] Resume recovery failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  })();
  recoveryInFlight = run;
  try {
    await run;
  } finally {
    if (recoveryInFlight === run) recoveryInFlight = null;
  }
}

function onResume(): void {
  void handleSystemResume();
}

export function startWakeRecovery(): void {
  if (listening) return;
  listening = true;
  powerMonitor.on("resume", onResume);
}

export function stopWakeRecovery(): void {
  if (!listening) return;
  listening = false;
  powerMonitor.removeListener("resume", onResume);
}
