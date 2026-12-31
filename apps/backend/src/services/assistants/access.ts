// An assistant may use only what it had at admission and still has now.
// Check again at the write because an earlier call can outlive a change of access.

import { z } from "zod";
import { setLocalAppsAccess } from "@shared/api/assistants";
import type { AssistantAccess } from "@shared/types/assistants";
import type { AssistantCaller, Caller } from "../../api/registry";
import { AppError } from "../../lib/errors";
import { currentAccountSession } from "../account-session";
import { getMachineId } from "../remote-machine.service";
import { getSetting } from "../settings.service";
import { DENIED, NOT_ALLOWED_YET, READ_ONLY } from "./sentences";
import * as store from "./store";

const localSetting = setLocalAppsAccess.input.extend({ key: z.string().regex(/^[a-f0-9]{64}$/) });

/** A missing or unreadable private preference leaves the listener off. */
export function localAppsSetting() {
  return (
    localSetting.safeParse(getSetting("local_apps")).data ?? { access: "off" as const, key: null }
  );
}

/** The account the desktop is signed in to and this computer's machine id in it. */
export function currentHost(): store.Host | null {
  const session = currentAccountSession();
  const machineId = session && getMachineId(session.accountId);
  return session && machineId ? { accountId: session.accountId, machineId } : null;
}

/** Names and approvals both belong to the account and machine that admitted this caller. */
export function storedAssistant(caller: AssistantCaller) {
  const host = currentHost();
  if (host?.accountId !== caller.host.accountId || host.machineId !== caller.host.machineId) return;
  return store.findAssistant(host, caller.clientId);
}

/** The refusal for an assistant whose access does not allow `wanted`, or null when it does. */
function refusal(access: AssistantAccess | undefined, wanted: "read" | "operate"): string | null {
  if (access === "operate" || (access === "read" && wanted === "read")) return null;
  if (access === "denied") return DENIED;
  if (access === "read") return READ_ONLY;
  return NOT_ALLOWED_YET;
}

/** Closing the connection stops new requests, but an MCP batch can still be running. */
export function refusalFor(caller: Caller, wanted: "read" | "operate"): string | null {
  if (!("admittedAs" in caller)) return null;
  const now =
    caller.kind === "local-app" ? localAppsSetting().access : storedAssistant(caller)?.access;
  if (now === "off") return "Access for apps on this computer is off.";
  if (caller.kind === "local-app" && caller.revoked.aborted)
    return "This address was turned off or replaced.";
  return refusal(caller.admittedAs, wanted) ?? refusal(now, wanted);
}

/** Check the current decision immediately before a tool writes. */
export function assertMayWrite(caller: Caller): void {
  const refusal = refusalFor(caller, "operate");
  if (refusal) throw new AppError(403, refusal);
}
