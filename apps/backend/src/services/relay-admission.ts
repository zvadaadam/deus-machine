// backend/src/services/relay-admission.ts
// Who a relay client is and whether this computer lets it in. Only the decision:
// it issues no grant and opens no connection. relay.service.ts hands in how to
// read the grant on file and the approval setting, and carries the answer out.

import type { RelayFrame } from "@shared/types/relay";
import type { Host } from "./assistants";
import type { PairedDevice } from "./remote-auth.service";

/** The relay verified another account than the one this computer's tunnel serves. */
export const OTHER_ACCOUNT = "This computer is signed in to another Deus account";

type Admission =
  /** Its sign-in is still to be verified, for this account and machine (`admitAssistant`). */
  | { as: "assistant"; host: Host }
  /** The account's own browser with no grant yet: it gets one, for this account and machine. */
  | { as: "new-browser"; host: Host }
  | { as: "device"; device: PairedDevice }
  | { as: "refused"; reason: string };

/**
 * `client.accountId` is the account the relay verified; `host` is the account and
 * machine the tunnel serves. Whatever the client offers, the two must be the same account.
 */
export function decideAdmission(
  client: Extract<RelayFrame, { type: "client_connected" }>,
  host: Host | null,
  requireApproval: () => boolean,
  findGrant: (token: string) => PairedDevice | null
): Admission {
  const credential = client.deviceToken;
  const served = host?.accountId === client.accountId ? host : null;
  // On the wire every offer is a `deviceToken`. An assistant's sign-in is a JWT (three
  // parts) and Deus Cloud declares no `mode` for it, so its shape tells it from a grant
  // (64 hex characters). The shape only routes it: `admitAssistant` verifies it.
  if (credential?.split(".", 4).length === 3) {
    return served ? { as: "assistant", host: served } : { as: "refused", reason: OTHER_ACCOUNT };
  }
  if (!credential && client.mode === "account") {
    if (!served) return { as: "refused", reason: OTHER_ACCOUNT };
    if (requireApproval()) return { as: "refused", reason: "approval_required" };
    return { as: "new-browser", host: served };
  }
  // A grant works only for the account and machine it was made for: removing the
  // computer from the account retires its grants, and a revoked one is never replaced.
  const device = credential ? findGrant(credential) : null;
  return served && device?.account_id === served.accountId && device.machine_id === served.machineId
    ? { as: "device", device }
    : { as: "refused", reason: "Invalid device token" };
}
