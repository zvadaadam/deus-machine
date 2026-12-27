// Check which credentials the tunnel accepts for this account and machine.
// Each case supplies a relay frame and the grant the Mac has on file.

import { describe, expect, it } from "vitest";
import type { PairedDevice } from "../../../src/services/remote-auth.service";
import { decideAdmission, OTHER_ACCOUNT } from "../../../src/services/relay-admission";

const HOST = { accountId: "user_a", machineId: "0123456789abcdef" };
const GRANT = "f".repeat(64);
const SIGN_IN = "header.payload.signature";
const PHONE: PairedDevice = {
  id: "phone",
  name: "Phone",
  token_hash: "hash",
  account_id: HOST.accountId,
  machine_id: HOST.machineId,
  ip_address: null,
  user_agent: null,
  last_seen_at: "2026-12-26",
  created_at: "2026-12-26",
};

interface Arrival {
  credential?: string;
  mode?: "token" | "account";
  /** The account the relay verified. */
  account?: string;
  host?: typeof HOST | null;
  requireApproval?: boolean;
  /** The grant this computer keeps under `GRANT`. */
  kept?: PairedDevice | null;
}

function arrive({
  credential = "",
  mode,
  account = HOST.accountId,
  host = HOST,
  requireApproval = false,
  kept = PHONE,
}: Arrival) {
  return decideAdmission(
    { type: "client_connected", clientId: "c1", deviceToken: credential, accountId: account, mode },
    host,
    () => requireApproval,
    (token) => (token === GRANT ? kept : null)
  );
}

const elsewhere: [string, Arrival][] = [
  ["the relay verified another account", { account: "user_b" }],
  ["the tunnel serves no account", { host: null }],
];

it("tries a three-part token as a sign-in and other credentials as grants", () => {
  const frame = { type: "client_connected", clientId: "c", accountId: HOST.accountId } as const;
  const check = (deviceToken: string, mode?: Arrival["mode"]) =>
    decideAdmission(
      { ...frame, deviceToken, mode },
      HOST,
      () => false,
      () => PHONE
    ).as;
  expect(check("a.b.c")).toBe("assistant");
  expect(check("deus_device_grant")).toBe("device");
  expect(check("a.b.c.d")).toBe("device");
  expect(check("")).toBe("refused");
  expect(check("", "account")).toBe("new-browser");
  for (const mode of ["account", "token"] as const) {
    expect(check("a.b.c", mode)).toBe("assistant");
    expect(check(GRANT, mode)).toBe("device");
  }
});

it("reads the approval setting only for a new browser on the hosted account", () => {
  const browser = {
    type: "client_connected",
    clientId: "c",
    accountId: HOST.accountId,
    deviceToken: "",
    mode: "account",
  } as const;
  let reads = 0;
  const requireApproval = () => {
    reads++;
    return true;
  };
  const findGrant = (token: string) => (token === GRANT ? PHONE : null);

  for (const deviceToken of [SIGN_IN, GRANT, "revoked"]) {
    decideAdmission({ ...browser, deviceToken }, HOST, requireApproval, findGrant);
  }
  decideAdmission({ ...browser, mode: "token" }, HOST, requireApproval, findGrant);
  decideAdmission({ ...browser, accountId: "user_b" }, HOST, requireApproval, findGrant);
  expect(reads).toBe(0);
  decideAdmission(browser, HOST, requireApproval, findGrant);
  expect(reads).toBe(1);
});

describe("an assistant's sign-in", () => {
  it.each<Arrival>([{}, { mode: "token" }, { mode: "account" }, { requireApproval: true }])(
    "is known by its shape and still to be verified for this account and machine (%j)",
    (arrival) => {
      // Deus Cloud sends no mode, and the approval setting is about browsers: neither changes it.
      expect(arrive({ credential: SIGN_IN, ...arrival })).toEqual({ as: "assistant", host: HOST });
    }
  );

  it.each(elsewhere)("is refused unverified when %s", (_case, arrival) => {
    expect(arrive({ credential: SIGN_IN, ...arrival })).toEqual({
      as: "refused",
      reason: OTHER_ACCOUNT,
    });
  });
});

describe("a browser with no grant", () => {
  const browser: Arrival = { mode: "account" };

  it("is let in for this account and machine", () => {
    expect(arrive(browser)).toEqual({ as: "new-browser", host: HOST });
  });

  it("needs a pairing code when the person asks for one", () => {
    expect(arrive({ ...browser, requireApproval: true })).toEqual({
      as: "refused",
      reason: "approval_required",
    });
  });

  it.each(elsewhere)(
    "is refused when %s, without saying whether a code would help",
    (_case, arrival) => {
      expect(arrive({ ...browser, requireApproval: true, ...arrival })).toEqual({
        as: "refused",
        reason: OTHER_ACCOUNT,
      });
    }
  );

  it("is refused when it does not ask to be let in by its account", () => {
    for (const mode of [undefined, "token"] as const) {
      expect(arrive({ mode })).toEqual({ as: "refused", reason: "Invalid device token" });
    }
  });
});

describe("a paired device's grant", () => {
  it("lets the device in, whatever the approval setting says of new browsers", () => {
    expect(arrive({ credential: GRANT, requireApproval: true })).toEqual({
      as: "device",
      device: PHONE,
    });
  });

  it.each<[string, Arrival]>([
    ...elsewhere,
    ["it was revoked", { kept: null }],
    ["it was made under another account", { kept: { ...PHONE, account_id: "user_b" } }],
    [
      "it was made for a machine the account removed",
      { kept: { ...PHONE, machine_id: "fedcba9876543210" } },
    ],
    [
      "it was made on the local network",
      { kept: { ...PHONE, account_id: null, machine_id: null } },
    ],
    // A dead grant is not a missing one: it is never replaced by a new one.
    ["it was revoked and its browser names its account", { kept: null, mode: "account" }],
  ])("is refused when %s", (_case, arrival) => {
    expect(arrive({ credential: GRANT, ...arrival })).toEqual({
      as: "refused",
      reason: "Invalid device token",
    });
  });
});
