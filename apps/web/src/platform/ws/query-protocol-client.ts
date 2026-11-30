/**
 * Application binding for the currently selected runtime. Operational state lives
 * in RuntimeClient; features can hold an instance to address a particular host.
 * The function exports preserve existing callers while the shell selects scope.
 */
import {
  getDeploymentMode,
  getServerIdFromUrl,
  resolveBackendEndpoints,
} from "@/shared/config/backend.config";
import { queryClient, setActiveQueryClient } from "@/shared/api/queryClient";
import { cloudSessionClaims, readCloudSessionBearer, readRelayAccount } from "./cloud-session";
import {
  getStoredToken,
  onDeviceAuthChange,
  signOut,
  storeToken,
  needsRemoteAuth,
} from "./device-auth";
import { describeDevice } from "@/features/auth/lib/device-name";
import {
  expireRelayAccount,
  fetchRelayTicket,
  isApprovalRequired,
  markApprovalRequired,
  markMachineUnavailable,
  relayProtocols,
  RelayTicketError,
} from "./relay-access";
import {
  RuntimeClient,
  RuntimeError,
  type CallArgs,
  type QueryRequestInterceptor,
  type ToolResponseInterceptor,
} from "./runtime-client";
import type { AnyOp, OutputOf } from "@shared/api/op";
export { RuntimeClient, RuntimeError, OpError } from "./runtime-client";
export { runtimeForQueryClient } from "./runtime-client";
export type { QueryRequestInterceptor, ToolResponseInterceptor } from "./runtime-client";

let active: RuntimeClient | undefined;
let selected:
  | { host: string; mode: string; token: string | null; account: string | null }
  | undefined;
let nextGrant = 0;
const runtimeListeners = new Set<() => void>();
/** A stream followed app-wide: how to start it on a client, and how to stop the current one. */
interface Follow {
  start: (client: RuntimeClient) => () => void;
  stop: () => void;
}
const follows = new Set<Follow>();
const connectionListeners = new Set<(connected: boolean) => void>();
// These are adapter registrations, not operation/cache state. Each new runtime
// receives the adapter appropriate to its mode; pending work stays on its owner.
let requestAdapter: { mode: string; request: QueryRequestInterceptor } | null = null;
let toolAdapter: ToolResponseInterceptor | null = null;
let stopAuthListener: (() => void) | undefined;

function cloudCredential(): string | null {
  return readCloudSessionBearer();
}

function browserDeviceName(): string {
  if (typeof navigator === "undefined") return "Web browser";
  return describeDevice(navigator.userAgent ?? "", {
    touch: (navigator.maxTouchPoints ?? 0) > 1,
  });
}

export function selectRuntime(serverId?: string): RuntimeClient {
  const mode = getDeploymentMode();
  const relay = mode === "web-production";
  const host = relay ? (serverId ?? getServerIdFromUrl() ?? "") : mode;
  const deviceAuth = needsRemoteAuth(mode);
  const grantHost = relay ? host : "standalone";
  // Through the relay a runtime belongs to one account: its tickets and grant.
  const relayAccount = relay ? readRelayAccount() : null;
  // The hosted bearer still identifies its account after expiry.
  const hostedBearer = mode === "web-direct" ? cloudCredential() : null;
  let account: string | null = mode;
  if (relay) account = relayAccount?.accountId ?? null;
  else if (mode === "web-direct") account = cloudSessionClaims(hostedBearer)?.sub ?? null;
  const token = deviceAuth ? getStoredToken(grantHost, relay ? account : undefined) : hostedBearer;
  if (
    active &&
    !["disposed", "revoked"].includes(active.getState()) &&
    selected?.host === host &&
    selected.mode === mode &&
    selected.token === token &&
    selected.account === account
  )
    return active;

  const firstCache = active ? undefined : queryClient;
  active?.dispose();
  selected = { host, mode, token, account };
  let currentToken = token;
  const deviceName = relay ? browserDeviceName() : undefined;
  const client = new RuntimeClient(
    { host, account: account ?? "signed-out", grant: `grant-${++nextGrant}` },
    {
      queryClient: firstCache,
      // Capture host, account and credential now. A later route/token change cannot
      // redirect this client's retries or authenticate it with another host's grant.
      open: async () => {
        const { wsUrl } = await resolveBackendEndpoints(relay ? host : undefined, mode);
        if (!relay) return new WebSocket(wsUrl);
        // Without an account nothing can admit this runtime; stop instead of redialing.
        if (!relayAccount) throw new RuntimeError("rejected", "Sign in to reach this computer");
        let ticket: string;
        try {
          // A ticket opens one socket, so every dial asks Deus Cloud for a fresh one.
          ticket = await fetchRelayTicket(relayAccount, host);
        } catch (error) {
          if (!(error instanceof RelayTicketError) || error.kind === "unavailable") throw error;
          // An expired session, a computer the account lacks, or a refusal will not
          // change by redialing.
          if (active === client) {
            if (error.kind === "expired") expireRelayAccount(relayAccount);
            else markMachineUnavailable(relayAccount.accountId, host);
          }
          throw new RuntimeError("rejected", error.message);
        }
        return new WebSocket(wsUrl, relayProtocols(ticket));
      },
      authenticate: deviceAuth
        ? () => {
            if (currentToken) {
              return { type: relay ? "authenticate" : "initialize", token: currentToken };
            }
            if (relay && relayAccount && !isApprovalRequired(relayAccount.accountId, host)) {
              return {
                type: "authenticate",
                token: "",
                mode: "account",
                deviceName,
              };
            }
            throw new Error("Device authorization required");
          }
        : undefined,
      onAuthenticated:
        relay && relayAccount
          ? (frame) => {
              const minted = typeof frame.deviceToken === "string" ? frame.deviceToken : null;
              if (!minted || active !== client) return;
              currentToken = minted;
              // Update `selected.token` BEFORE storing so the auth-change listener
              // sees the active runtime already matches and keeps the live socket open.
              if (selected && selected.host === host && selected.account === account) {
                selected = { ...selected, token: minted };
              }
              try {
                storeToken(minted, deviceName, grantHost, relayAccount.accountId);
              } catch {
                /* localStorage unavailable — live socket remains authenticated */
              }
            }
          : undefined,
      onAuthFailure: deviceAuth
        ? () => {
            if (active === client) {
              if (relay && relayAccount) {
                markApprovalRequired(relayAccount.accountId, host);
              }
              signOut(grantHost, relay ? account : undefined);
            }
          }
        : undefined,
      request: requestAdapter?.mode === mode ? requestAdapter.request : undefined,
      toolResponse: toolAdapter ?? undefined,
    }
  );
  active = client;
  if (typeof document !== "undefined") {
    const wakeWhenVisible = () => {
      if (document.visibilityState === "visible") client.wake();
    };
    window.addEventListener("online", client.wake);
    document.addEventListener("visibilitychange", wakeWhenVisible);
    client.onDispose(() => {
      window.removeEventListener("online", client.wake);
      document.removeEventListener("visibilitychange", wakeWhenVisible);
    });
  }
  setActiveQueryClient(client.queryClient);
  // The disposed client dropped its listeners; the app-wide ones move to this one.
  for (const entry of follows) entry.stop = entry.start(client);
  client.onConnectionChange((connected) => {
    for (const callback of connectionListeners) {
      try {
        callback(connected);
      } catch (error) {
        console.error("[WS] Connection listener failed:", error);
      }
    }
  });
  stopAuthListener ??= onDeviceAuthChange(() => {
    if (selected) selectRuntime(selected.host);
  });
  for (const callback of runtimeListeners) callback();
  return client;
}

export function getRuntimeClient(): RuntimeClient {
  return active ?? selectRuntime();
}
export function onRuntimeChange(callback: () => void): () => void {
  runtimeListeners.add(callback);
  return () => {
    runtimeListeners.delete(callback);
  };
}

export const connect = (serverId?: string): Promise<void> =>
  (serverId === undefined ? getRuntimeClient() : selectRuntime(serverId)).connect();
export const isConnected = (): boolean => getRuntimeClient().isConnected();
/**
 * Follow a stream on the selected host, and on whichever host is selected
 * after it: an app-wide store keeps listening through a change of host. A
 * component follows its own runtime instead (`useStream`).
 */
export const follow: RuntimeClient["follow"] = (stream, filter, onEvent, options) => {
  const entry: Follow = {
    start: (client) => client.follow(stream, filter, onEvent, options),
    stop: () => {},
  };
  entry.stop = entry.start(getRuntimeClient());
  follows.add(entry);
  return () => {
    follows.delete(entry);
    entry.stop();
  };
};
/** Run an operation from `shared/api` on the selected host. See `RuntimeClient.call`. */
export function call<O extends AnyOp>(op: O, ...args: CallArgs<O>): Promise<OutputOf<O>> {
  return getRuntimeClient().call(op, ...args);
}
export const sendToolResponse: RuntimeClient["sendToolResponse"] = (...args) =>
  getRuntimeClient().sendToolResponse(...args);
export const forceReconnect = (): void => getRuntimeClient().forceReconnect();
/** App-wide notifications follow the selected runtime; domain hooks use its instance. */
export function onConnectionChange(callback: (connected: boolean) => void): () => void {
  connectionListeners.add(callback);
  return () => {
    connectionListeners.delete(callback);
  };
}
export function setQueryRequestInterceptor(
  request: QueryRequestInterceptor | null,
  mode: string = getDeploymentMode()
): void {
  requestAdapter = request ? { mode, request } : null;
  const activeMode = getDeploymentMode();
  getRuntimeClient().setQueryRequestInterceptor(request && activeMode === mode ? request : null);
}
export function setToolResponseInterceptor(response: ToolResponseInterceptor | null): void {
  toolAdapter = response;
  active?.setToolResponseInterceptor(response);
}

if (import.meta.hot) {
  // Component edits keep the connection; a transport replacement reloads all
  // consumers together so no old facade can continue using a disconnected owner.
  import.meta.hot.accept(() => window.location.reload());
  import.meta.hot.dispose(() => {
    active?.dispose();
    stopAuthListener?.();
  });
}
