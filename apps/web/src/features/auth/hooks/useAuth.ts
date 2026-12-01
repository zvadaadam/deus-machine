import { useCallback, useMemo, useSyncExternalStore } from "react";
import {
  getStoredToken,
  storeToken,
  onDeviceAuthChange,
  needsRemoteAuth,
} from "@/platform/ws/device-auth";
import {
  clearApprovalRequired,
  clearMachineUnavailable,
  isApprovalRequired,
  isMachineUnavailable,
  onApprovalRequiredChange,
  onMachineAvailability,
  readRelayAccount,
  type RelayAccount,
} from "@/platform/ws/relay-access";
import { getDeploymentMode } from "@/shared/config/backend.config";
import { peekPairCode } from "../lib/pairing-link";
export {
  getStoredToken,
  storeToken,
  clearToken,
  signOut,
  needsRemoteAuth,
} from "@/platform/ws/device-auth";

export interface AuthState {
  /** Web (web-direct or relay): the Deus account this browser is signed in to. */
  account: RelayAccount | null;
  /** Web (web-direct or relay): sign in first before accessing cloud or remote computers. */
  needsAccount: boolean;
  /** Relay only: Deus Cloud has no such computer for this account. */
  machineUnavailable: boolean;
  /** Local credential presence or same-account relay admission. */
  hasDeviceGrant: boolean;
  onPaired: (token: string, deviceName?: string) => void;
  /** Relay only: ask Deus Cloud about this computer again. */
  retryMachine: () => void;
}

function subscribe(callback: () => void): () => void {
  const stopAuth = onDeviceAuthChange(callback);
  const stopAvailability = onMachineAvailability(callback);
  const stopApproval = onApprovalRequiredChange(callback);
  return () => {
    stopAuth();
    stopAvailability();
    stopApproval();
  };
}

export function useAuth(serverId?: string): AuthState {
  const mode = getDeploymentMode();
  const requiresAuth = needsRemoteAuth(mode);
  const relay = mode === "web-production";
  const webAccount = relay || mode === "web-direct";
  // One primitive snapshot, so React re-renders exactly when any state changes.
  const snapshot = useSyncExternalStore(
    subscribe,
    () => {
      const account = webAccount ? readRelayAccount() : null;
      const unavailable =
        relay && !!account && !!serverId && isMachineUnavailable(account.accountId, serverId);
      const approvalNeeded =
        relay && !!account && !!serverId && isApprovalRequired(account.accountId, serverId);
      const storedGrant = !!getStoredToken(serverId, relay ? account?.accountId : undefined);
      const hasLinkCode = relay && !!serverId && peekPairCode(serverId) !== null;
      // Relay browsers on the same Deus account connect directly unless the Mac
      // explicitly requires manual code approval (or a QR/link code is present).
      const grant =
        !requiresAuth || storedGrant || (relay && !!account && !approvalNeeded && !hasLinkCode);
      return JSON.stringify([account?.bearer ?? null, grant, unavailable]);
    },
    () => JSON.stringify([null, !requiresAuth, false])
  );
  const [bearer, hasDeviceGrant, machineUnavailable] = JSON.parse(snapshot) as [
    string | null,
    boolean,
    boolean,
  ];
  const account = useMemo(
    () => (bearer ? readRelayAccount() : null),
    // The bearer identifies the session; re-read its claims only when it changes.
    [bearer]
  );
  const onPaired = useCallback(
    (token: string, deviceName?: string) => {
      if (relay && account && serverId) {
        clearApprovalRequired(account.accountId, serverId);
      }
      storeToken(token, deviceName, serverId, relay ? (account?.accountId ?? null) : undefined);
    },
    [serverId, relay, account]
  );
  const retryMachine = useCallback(() => {
    if (account && serverId) clearMachineUnavailable(account.accountId, serverId);
  }, [account, serverId]);
  return {
    account,
    needsAccount: webAccount && !account,
    machineUnavailable,
    hasDeviceGrant,
    onPaired,
    retryMachine,
  };
}
