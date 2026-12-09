import { useMemo, useSyncExternalStore } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { capabilities } from "@/platform/capabilities";
import { onDeviceAuthChange } from "@/platform/ws/device-auth";
import {
  expireRelayAccount,
  fetchMachineStatus,
  listMachines,
  readRelayAccount,
  RelayTicketError,
  type RelayMachineStatus,
  type RemoteMachine,
} from "@/platform/ws/relay-access";
import { isRelayMode, RELAY_BASE_URL } from "@/shared/config/backend.config";
import {
  isCloudDirectWebMode,
  isRelayEntryPath,
  servesCloudAtRoot,
} from "@/shared/config/webDirectMode";

const EMPTY_MACHINES: RemoteMachine[] = [];

export interface RemoteMachineWithStatus extends RemoteMachine {
  /** Live relay status: true = online, false = offline, null = checking/unknown. */
  online: boolean | null;
  status: RelayMachineStatus | null;
}

function useAccountSnapshot(): string | null {
  return useSyncExternalStore(
    onDeviceAuthChange,
    () => readRelayAccount()?.bearer ?? null,
    () => null
  );
}

/**
 * The signed-in web user's registered computers, enriched with live tunnel
 * status from the relay. Disabled on Electron desktop and local web-dev builds.
 */
export function useRemoteMachines({ enabled = true }: { enabled?: boolean } = {}) {
  const bearer = useAccountSnapshot();
  const account = useMemo(() => (bearer ? readRelayAccount() : null), [bearer]);
  const isRelayPath =
    !import.meta.env.VITE_BACKEND_PORT &&
    typeof window !== "undefined" &&
    isRelayEntryPath(window.location.pathname);
  const webRemoteCapable =
    !capabilities.isDesktop &&
    (isCloudDirectWebMode() || isRelayMode() || servesCloudAtRoot() || isRelayPath);
  const active = enabled && webRemoteCapable && account !== null;

  const listQuery = useQuery({
    queryKey: ["remote-machines", account?.accountId ?? "signed-out"],
    queryFn: async ({ signal }) => {
      if (!account) return [];
      try {
        return await listMachines(account, signal);
      } catch (error) {
        if (error instanceof RelayTicketError && error.kind === "expired") {
          expireRelayAccount(account);
        }
        throw error;
      }
    },
    enabled: active,
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
  });

  const rawMachines = listQuery.data ?? EMPTY_MACHINES;

  const statusQueries = useQueries({
    queries: rawMachines.map((machine) => ({
      queryKey: ["remote-machines", "status", account?.accountId ?? "", machine.id],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        account ? fetchMachineStatus(account, machine.id, RELAY_BASE_URL, signal) : null,
      enabled: active && Boolean(account),
      staleTime: 20_000,
      refetchInterval: 45_000,
      retry: false,
    })),
  });

  const machines: RemoteMachineWithStatus[] = useMemo(
    () =>
      rawMachines.map((machine, index) => {
        const status = statusQueries[index]?.data ?? null;
        return {
          ...machine,
          online: status ? status.online : null,
          status,
        };
      }),
    [rawMachines, statusQueries]
  );

  return {
    account,
    machines,
    isLoading: active && listQuery.isLoading,
    isError: active && listQuery.isError,
    error: listQuery.error,
    refetch: listQuery.refetch,
  };
}
