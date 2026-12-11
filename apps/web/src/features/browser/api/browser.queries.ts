/**
 * Browser-feature TanStack Query hooks.
 *
 * - `useLocalServers()` — subscribes to the backend's `localServers` resource
 *   (OS port scan + lazy title/theme probe) and returns the live snapshot.
 * - `useLocalPreviews()` — subscribes to the backend's `localPreviews` resource
 *   (active remote preview grants served by this computer).
 */

import { useQuery } from "@tanstack/react-query";
import { api } from "@shared/api";
import { useQuerySubscription } from "@/shared/hooks/useQuerySubscription";
import { call } from "@/platform/ws";
import type { LocalServersSnapshot } from "@shared/types";

export interface LocalPreviewGrant {
  port: number;
  url: string;
}

const EMPTY_SNAPSHOT: LocalServersSnapshot = {
  servers: [],
  isLoading: false,
  refreshedAt: null,
};

const EMPTY_PREVIEWS: LocalPreviewGrant[] = [];

const LOCAL_SERVERS_KEY = ["browser", "local-servers"] as const;
export const LOCAL_PREVIEWS_KEY = ["browser", "local-previews"] as const;

export function useLocalServers(enabled = true): {
  data: LocalServersSnapshot;
  isLoading: boolean;
} {
  useQuerySubscription(api.localServers, { queryKey: LOCAL_SERVERS_KEY, enabled });

  const query = useQuery({
    queryKey: LOCAL_SERVERS_KEY,
    queryFn: () => call(api.localServers),
    enabled,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });

  return {
    data: query.data ?? EMPTY_SNAPSHOT,
    isLoading: enabled && query.isLoading,
  };
}

export function useLocalPreviews(enabled = true): {
  data: LocalPreviewGrant[];
  isLoading: boolean;
} {
  useQuerySubscription(api.localPreviews, { queryKey: LOCAL_PREVIEWS_KEY, enabled });

  const query = useQuery({
    queryKey: LOCAL_PREVIEWS_KEY,
    queryFn: () => call(api.localPreviews),
    enabled,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });

  return {
    data: query.data ?? EMPTY_PREVIEWS,
    isLoading: enabled && query.isLoading,
  };
}
