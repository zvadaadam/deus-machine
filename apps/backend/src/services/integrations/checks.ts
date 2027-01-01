// backend/src/services/integrations/checks.ts
// Check: reach an app's server the way a turn will, and list its tools
// ("Ready · 24 tools"). What the server listed is kept on the app's row; its
// page reads the list on demand.

import { getErrorMessage } from "@shared/lib/errors";
import { cloudAccountConnected } from "./auth/cloud-accounts";
import { findApp } from "./catalog";
import { credentialsFor } from "./credentials";
import { integrationsChanged, markNeedsReauth } from "./events";
import { probeServer } from "./probe";
import { directServer } from "./runtime";
import { getConnection, getInstallation, recordAppCheck, type InstallationRow } from "./store";

const checksInFlight = new Map<string, Promise<void>>();

/** A sign-in can reuse the very same account row. Only the new check may write. */
export function retireAppCheck(appId: string) {
  checksInFlight.delete(appId);
}

export function checkApp(appId: string): Promise<void> {
  const inFlight = checksInFlight.get(appId);
  if (inFlight) return inFlight;
  const row = getInstallation("app", appId);
  if (!row) return Promise.resolve();
  const at = new Date().toISOString();
  const current = (): boolean => checksInFlight.get(appId) === run;
  const run = runCheck(row, current)
    .then((result) => {
      if (!result || !current()) return;
      // Cloud reconciliation can drop a previous owner’s account without calling forgetAccounts.
      if (getInstallation("app", appId)?.connectionId !== row.connectionId) return;
      checksInFlight.delete(appId);
      if (result.reauth && row.connectionId) markNeedsReauth(row.connectionId, result.reauth);
      recordAppCheck(appId, { ...result, at });
      integrationsChanged();
    })
    .catch((error) => console.warn(`[Integrations] Checking ${appId} failed:`, error))
    .finally(() => {
      if (current()) checksInFlight.delete(appId);
    });
  checksInFlight.set(appId, run);
  return run;
}

/** A refusal even with a fresh credential calls for a new sign-in. */
async function runCheck(row: InstallationRow, current: () => boolean) {
  const app = findApp(row.itemId);
  if (!app) return;
  for (const retry of [false, true]) {
    const connection = row.connectionId ? getConnection(row.connectionId) : null;
    const fresh = retry || connection?.kind === "cli";
    const credentials = await credentialsFor(app, connection, { fresh });
    if (!current()) return;
    if (!credentials.ok) {
      const reauth =
        credentials.reauth && connection?.status === "active" ? credentials.reason : undefined;
      return { error: credentials.reason, reauth };
    }
    const held = connection?.kind === "managed" ? connection : null;
    if (held) {
      // A broker lists tools even when the account behind them has expired.
      try {
        if (!(await cloudAccountConnected(held))) {
          const reason = `${app.name} is no longer signed in`;
          return { error: reason, reauth: reason };
        }
      } catch (error) {
        return { error: getErrorMessage(error) };
      }
      if (!current()) return;
    }
    const result = await probeServer(credentials.cloud ?? directServer(app, credentials));
    if (result.ok) return { tools: result.tools, error: null };
    // Deus Cloud refusing the Deus session says nothing about the app's account.
    if (!result.unauthorized || !connection || held) return { error: result.error };
    if (retry) return { error: result.error, reauth: "Its server refused the saved sign-in" };
    if (!current()) return;
  }
}

/** @internal Wait for the checks under way (tests). */
export async function settleChecks(): Promise<void> {
  await Promise.allSettled([...checksInFlight.values()]);
}
