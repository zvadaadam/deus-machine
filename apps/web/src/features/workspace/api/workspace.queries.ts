/**
 * Workspace Query Hooks
 * TanStack Query hooks for workspace-related data fetching
 */

import {
  useQuery,
  useMutation,
  useMutationState,
  useQueryClient,
  keepPreviousData,
} from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { produce } from "immer";
import { api } from "@shared/api";
import type { InputOf } from "@shared/api/op";
import { toast } from "sonner";
import { getErrorMessage } from "@shared/lib/errors";
import {
  openExternal,
  openExternalPending,
  type PendingExternalWindow,
} from "@/platform/native/window";
import { call } from "@/platform/ws";
import { useRuntimeClient } from "@/platform/ws/useRuntimeClient";
import { queryKeys } from "@/shared/api/queryKeys";
import { useQuerySubscription } from "@/shared/hooks/useQuerySubscription";
import type { RepoGroup, DiffStats, Workspace } from "../types";
import type { WorkspaceStatus } from "@shared/enums";
import { mergeWorkspaceDelta } from "../lib/workspace.utils";
import { diffStatsToAsk, isWorkspaceWorking } from "../lib/diffStats";
import { hasCheckout } from "../lib/startState";
import { track } from "@/platform/analytics";
import { tempo } from "@/shared/lib/tempo";
import { isCloudDirectWebMode } from "@/shared/config/webDirectMode";
import { useWorkspaceStore } from "../store/workspaceStore";

// Include errors so a failed start stays visible with its reason.
// Optimistic writes must use this state in their query key to reach the cache the sidebar renders.
export const SIDEBAR_WORKSPACE_STATE = "ready,initializing,error";
const removeWorkspaceKey = ["removeWorkspace"] as const;

// The host's own list: what exists, whatever a pending write hides in the sidebar.
// The query reads once for the first paint, and the subscription pushes each new value into the cache.
export function useHostWorkspaces(
  state: string = SIDEBAR_WORKSPACE_STATE,
  select?: (groups: RepoGroup[]) => RepoGroup[]
) {
  const queryKey = queryKeys.workspaces.byRepo(state);
  useQuerySubscription(api.workspaces, {
    queryKey,
    params: { state },
    mergeDelta: mergeWorkspaceDelta,
  });

  return useQuery({
    queryKey,
    queryFn: () => call(api.workspaces, { state }),
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    select,
  });
}

// The host publishes the removal before acknowledging it. Until then, hide it only in the view.
export function useWorkspacesByRepo(state: string = SIDEBAR_WORKSPACE_STATE) {
  const pending = useMutationState({
    filters: { mutationKey: removeWorkspaceKey, status: "pending" },
    select: (mutation) => mutation.state.variables as string | string[],
  }).flat();
  const pendingProjects = useMutationState({
    filters: { mutationKey: [api.removeRepo.name], status: "pending" },
    select: (mutation) => (mutation.state.variables as InputOf<typeof api.removeRepo>).repoId,
  });
  return useHostWorkspaces(
    state,
    pending.length || pendingProjects.length
      ? (groups) =>
          groups
            .filter((group) => !pendingProjects.includes(group.repo_id))
            .map((group) => ({
              ...group,
              workspaces: group.workspaces.filter((workspace) => !pending.includes(workspace.id)),
            }))
      : undefined
  );
}

/**
 * Fetch diff stats for all sidebar workspaces in bulk.
 *
 * One query for the whole sidebar instead of a hook per row.
 * - Initial load: fetches ALL ready workspaces in parallel batches of 15
 * - Polling: re-fetches workspaces with a working chat every 5s
 * - Idle: no polling (staleTime 30s, refetch on window focus)
 * - On workspace list change: seeds from per-workspace cache, fetches only missing/working
 *
 * Guard: state === "ready" — initializing worktrees have incomplete git state
 * (missing HEAD, partial index → garbage diffs like +500K/-1M). Setup script
 * diffs remain visible: setup changes are ordinary working-tree changes.
 */
export function useBulkDiffStats(repoGroups: RepoGroup[]) {
  const queryClient = useQueryClient();

  const readyRows = useMemo(
    () => repoGroups.flatMap((g) => g.workspaces).filter((w) => w.state === "ready"),
    [repoGroups]
  );

  const workspaceIds = useMemo(() => [...new Set(readyRows.map((w) => w.id))].sort(), [readyRows]);
  const hasWorkingWorkspaces = readyRows.some(isWorkspaceWorking);

  return useQuery({
    queryKey: ["bulk-diff-stats", workspaceIds],
    enabled: workspaceIds.length > 0,
    staleTime: 30_000,
    placeholderData: keepPreviousData,
    refetchInterval: hasWorkingWorkspaces ? 5000 : false,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    queryFn: async () => {
      // Seed from per-workspace cache for workspaces we already have data for
      const results: Record<string, DiffStats> = {};
      for (const id of workspaceIds) {
        const cached = queryClient.getQueryData<DiffStats>(queryKeys.workspaces.diffStats(id));
        if (cached) results[id] = cached;
      }

      // Fetch: missing workspaces + working workspaces (need fresh data)
      const idsToFetch = diffStatsToAsk(readyRows, (id) => results[id]);

      if (idsToFetch.length === 0) return results;

      // Parallel batches of 15 — balances throughput vs resource pressure
      const BATCH_SIZE = 15;
      for (let i = 0; i < idsToFetch.length; i += BATCH_SIZE) {
        const batch = idsToFetch.slice(i, i + BATCH_SIZE);
        const settled = await Promise.allSettled(
          batch.map((workspaceId) => call(api.diffStats, { workspaceId }))
        );

        batch.forEach((id, j) => {
          if (settled[j].status === "fulfilled") {
            results[id] = settled[j].value;
            queryClient.setQueryData(queryKeys.workspaces.diffStats(id), settled[j].value);
          }
        });
      }

      return results;
    },
  });
}

/**
 * The open cloud workspace's channel just opened, or its computer woke: its diff
 * numbers are read again, instead of the zero read before (`lib/diffStats.ts`).
 */
export function rereadDiffStats(
  queryClient: Pick<ReturnType<typeof useQueryClient>, "removeQueries" | "invalidateQueries">,
  workspaceId: string
): void {
  queryClient.removeQueries({ queryKey: queryKeys.workspaces.diffStats(workspaceId), exact: true });
  void queryClient.invalidateQueries({ queryKey: ["bulk-diff-stats"] });
}

/** Read the diff once the checkout is ready. While a chat works, poll every five
 * seconds unless the file watcher already reports changes. */
export function useFileChanges(workspace: Workspace | null, isWatched = false) {
  const workspaceId = workspace?.state === "ready" ? workspace.id : null;
  return useQuery({
    queryKey: queryKeys.workspaces.diffFiles(workspaceId || ""),
    // Null means no successful read yet. With undefined data, a refetch clears the last error.
    initialData: null,
    initialDataUpdatedAt: 0,
    queryFn: () => call(api.diffFiles, { workspaceId: workspaceId! }),
    enabled: !!workspaceId,
    staleTime: 30000,
    // Events handle invalidation when watched; fall back to polling otherwise
    refetchInterval: !isWatched && isWorkspaceWorking(workspace) ? 5000 : false,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
  });
}

/**
 * Check GitHub integration availability and auth status.
 * Cached with 5-minute staleTime — rarely changes during a session.
 */
export function useGhStatus() {
  return useQuery({
    queryKey: queryKeys.github.ghStatus,
    queryFn: () => call(api.ghStatus),
    staleTime: 5 * 60 * 1000, // 5 minutes
    refetchOnWindowFocus: false,
  });
}

/**
 * Sign this computer's GitHub CLI in (`ghLogin`): GitHub's page opens, and
 * `page` holds the one-time code to enter there (and that page, `openPage`)
 * until gh is done, for the surface to show. Then `ghStatus` is read again;
 * `onSignedIn` runs once it shows the account.
 */
export function useGhSignIn(onSignedIn?: () => unknown, { quiet = false } = {}) {
  const ghStatus = useGhStatus();
  const [page, setPage] = useState<{ code: string; url: string } | null>(null);
  const runtime = useRuntimeClient();
  const mutation = useMutation({
    mutationFn: async (tab: PendingExternalWindow) => {
      const started = await runtime.call(api.ghLogin).catch((error) => {
        tab.cancel();
        throw error;
      });
      setPage(started);
      try {
        await tab.open(started.url);
        await runtime.call(api.ghLoginDone, undefined, { timeoutMs: 11 * 60_000 });
      } finally {
        setPage(null);
      }
      if (!(await ghStatus.refetch()).data?.isAuthenticated) {
        throw new Error("GitHub sign-in finished, but Deus could not verify it yet");
      }
      if (!quiet) toast.success("GitHub connected");
      await onSignedIn?.();
    },
    onError: (error) => toast.error(getErrorMessage(error)),
  });
  return {
    isPending: mutation.isPending,
    ghStatus,
    page,
    openPage: () => {
      if (page) void openExternal(page.url);
    },
    mutate: (tab = openExternalPending()) => mutation.mutate(tab),
  };
}

/**
 * Fetch open pull requests for a repository.
 * Used by the "Create Workspace from PR" picker modal.
 * Enabled only when a repoId is provided (i.e., modal is open).
 */
export function useRepoPrs(repoId: string | null) {
  return useQuery({
    queryKey: queryKeys.repos.prs(repoId || ""),
    queryFn: () => call(api.repoPrs, { repoId: repoId! }),
    enabled: !!repoId,
    staleTime: 30_000,
  });
}

/**
 * Fetch a repository's branches: origin's, or its own when it has no origin.
 * Used by BranchSelector (welcome screen + Create PR).
 *
 * The request rejects immediately if the WS isn't connected yet (common
 * during app startup and Vite HMR). We retry with exponential backoff
 * so the query self-heals once the WS is ready (~1-2s after load).
 */
export function useRepoBranches(repoId: string | null, organizationId?: string | null) {
  return useQuery({
    queryKey: queryKeys.repos.branches(repoId || "", organizationId),
    // A project with no folder here is read from GitHub, with this organization's access.
    queryFn: () => call(api.repoBranches, { repoId: repoId!, organizationId }),
    enabled: !!repoId,
    staleTime: 30_000,
    retry: 5,
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 10_000),
  });
}

/** How a workspace's pull request stands on GitHub. Not asked while this computer's gh is missing or signed out. */
export function usePRStatus(workspace: Workspace | null) {
  const github = useGhStatus().data;
  const workspaceId = workspace && hasCheckout(workspace) ? workspace.id : null;
  return useQuery({
    queryKey: queryKeys.workspaces.prStatus(workspaceId || ""),
    queryFn: () => call(api.prStatus, { workspaceId: workspaceId! }),
    enabled: !!workspaceId && (!github || (github.isInstalled && github.isAuthenticated)),
    staleTime: 10_000,
    // A working turn can open one. While one is open its checks can end and anyone can merge it. Focus asks
    // about the rest.
    refetchInterval: isWorkspaceWorking(workspace)
      ? 30_000
      : workspace?.pr_state === "open" && 60_000,
    refetchOnWindowFocus: true,
  });
}

/**
 * Fetch specific file diff.
 * Accepts `options.enabled` so callers can pause fetching while keeping the
 * query key stable (preserving cached diff data during collapse transitions).
 */
export function useFileDiff(
  workspaceId: string | null,
  filePath: string | null,
  options?: { enabled?: boolean }
) {
  const enabled = (options?.enabled ?? true) && !!workspaceId && !!filePath;
  return useQuery({
    queryKey: queryKeys.workspaces.diffFile(workspaceId || "", filePath || ""),
    queryFn: () => call(api.diffFile, { workspaceId: workspaceId!, file: filePath! }),
    enabled,
    staleTime: 10000, // Cache for 10s since diffs are expensive
  });
}

/** Params accepted by the create-workspace mutation. */
type CreateWorkspaceParams =
  | string
  | {
      repositoryId: string;
      /** 'cloud' provisions an agnt sandbox instead of a local worktree. */
      location?: "local" | "cloud";
      /** With `location: "cloud"`, the organization it starts in (the backend's default when absent). */
      organization_id?: string;
      source_branch?: string;
      pr_number?: number;
      pr_url?: string;
      pr_title?: string;
      target_branch?: string;
    };

/**
 * Create a workspace. The backend writes the row and answers at once (the
 * slow work runs in the background), and pushes the workspace list, so the
 * real row is in the sidebar within a frame or two: nothing is faked here.
 */
export function useCreateWorkspace() {
  return useMutation({
    mutationFn: async (params: CreateWorkspaceParams) => {
      const { repositoryId, ...options } =
        typeof params === "string" ? { repositoryId: params } : params;
      const { workspaceId } = await call(api.createWorkspace, {
        repository_id: repositoryId,
        ...options,
      });
      // The full row arrives on the `workspaces` subscription.
      return { id: workspaceId, repository_id: repositoryId };
    },

    onSuccess: (_data, params) => {
      const repositoryId = typeof params === "string" ? params : params.repositoryId;
      track("workspace_created", { repository_id: repositoryId });
    },
  });
}

function useRemoveWorkspace(
  action: typeof api.archiveWorkspace | typeof api.deleteWorkspace,
  options?: { expectedStatus?: WorkspaceStatus }
) {
  const queryClient = useQueryClient();
  const runtime = useRuntimeClient();

  return useMutation({
    mutationKey: removeWorkspaceKey,
    mutationFn: (workspaceId: string) => runtime.call(action, { workspaceId, ...options }),
    retry: false,
    onSuccess: (_data, workspaceId) => {
      if (action === api.archiveWorkspace) {
        track("workspace_archived", { workspace_id: workspaceId });
        void queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.archived.all });
      }
    },
  });
}

/**
 * Archive one or several and tell the person once: progress only when it is slow, then Undo. Their rows
 * may be gone by then. With `expectedStatus` they go as a finished group: the host leaves one that has
 * moved on or is not at rest, and says why.
 */
export function useArchiveWorkspace(expectedStatus?: WorkspaceStatus) {
  const { mutateAsync: archive } = useRemoveWorkspace(api.archiveWorkspace, { expectedStatus });
  const { mutate: restore } = useUnarchiveWorkspace();
  return useCallback(
    async (...workspaceIds: string[]) => {
      let toastId: ReturnType<typeof toast.loading> | undefined;
      // A local archive usually finishes before a progress message can be read.
      const pending = setTimeout(() => {
        toastId = toast.loading("Archiving…");
      }, tempo.moderate.duration * 1000);
      const results = await Promise.allSettled(workspaceIds.map((id) => archive(id)));
      clearTimeout(pending);
      const archived = workspaceIds.filter((_, index) => results[index]!.status === "fulfilled");
      const refusals = new Set(
        results.flatMap((r) => (r.status === "rejected" ? getErrorMessage(r.reason) : []))
      );
      const { selectedWorkspaceId, selectWorkspace } = useWorkspaceStore.getState();
      if (selectedWorkspaceId && archived.includes(selectedWorkspaceId)) selectWorkspace(null);
      if (archived.length)
        toast.success(
          archived.length === 1 ? "Workspace archived" : `${archived.length} workspaces archived`,
          {
            id: toastId,
            duration: 5000,
            action: { label: "Undo", onClick: () => archived.forEach((id) => restore(id)) },
          }
        );
      if (refusals.size)
        toast.error([...refusals].join(" "), { id: archived.length ? undefined : toastId });
    },
    [archive, restore]
  );
}

export function useArchiveRepoWorkspaces(repoId: string) {
  const cache = useQueryClient();
  const runtime = useRuntimeClient();
  return useMutation({
    mutationKey: removeWorkspaceKey,
    mutationFn: (workspaceIds: string[]) =>
      runtime.call(api.archiveRepoWorkspaces, { repoId, workspaceIds }),
    retry: false,
    onSuccess: (_, ids) => {
      const { selectedWorkspaceId, selectWorkspace } = useWorkspaceStore.getState();
      if (selectedWorkspaceId && ids.includes(selectedWorkspaceId)) selectWorkspace(null);
      for (const id of ids) track("workspace_archived", { workspace_id: id });
      void cache.invalidateQueries({ queryKey: queryKeys.workspaces.archived.all });
    },
    onError: (error) => toast.error(getErrorMessage(error)),
    // Review fresh totals after success or a concurrent change on another window.
    onSettled: () => cache.invalidateQueries({ queryKey: [api.repoRemoval.name, repoId] }),
  });
}

export function useDeleteFailedWorkspace() {
  return useRemoveWorkspace(api.deleteWorkspace);
}

/**
 * Start a failed workspace again. Nothing optimistic: the backend flips the
 * row to "initializing" and pushes it, and a refusal leaves the failure shown.
 */
export function useRetryWorkspaceInit() {
  return useMutation({
    mutationFn: (workspaceId: string) => call(api.retryWorkspaceInit, { workspaceId }),
    retry: false,
  });
}

/**
 * Update workspace workflow status (backlog/in-progress/in-review/done/canceled).
 * Optimistic: updates sidebar immediately, WS subscription confirms.
 */
export function useUpdateWorkspaceStatus() {
  const queryClient = useQueryClient();
  const queryKey = queryKeys.workspaces.byRepo(SIDEBAR_WORKSPACE_STATE);

  return useMutation({
    mutationFn: (input: { workspaceId: string; status: WorkspaceStatus }) =>
      call(api.updateWorkspaceStatus, input),

    onMutate: async ({ workspaceId, status }) => {
      await queryClient.cancelQueries({ queryKey });
      let previousStatus: WorkspaceStatus | undefined;

      queryClient.setQueryData<RepoGroup[]>(queryKey, (old) => {
        if (!old) return old;
        return produce(old, (draft) => {
          for (const repo of draft) {
            const ws = repo.workspaces.find((w) => w.id === workspaceId);
            if (ws) {
              previousStatus = ws.status;
              ws.status = status;
              break;
            }
          }
        });
      });

      return { workspaceId, previousStatus };
    },

    onError: (error, _vars, context) => {
      toast.error(getErrorMessage(error));
      if (context?.previousStatus === undefined) return;
      queryClient.setQueryData<RepoGroup[]>(queryKey, (old) => {
        if (!old) return old;
        return produce(old, (draft) => {
          for (const repo of draft) {
            const ws = repo.workspaces.find((w) => w.id === context.workspaceId);
            if (ws) {
              ws.status = context.previousStatus!;
              break;
            }
          }
        });
      });
    },

    onSuccess: (_data, { workspaceId, status }) => {
      track("workspace_status_changed", { workspace_id: workspaceId, status });
    },

    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey });
    },
  });
}

export function useArchivedWorkspaces(
  repositoryId: string,
  count: number | undefined,
  open: boolean
) {
  return useQuery({
    queryKey: queryKeys.workspaces.archived.byRepo(repositoryId, count),
    queryFn: () => call(api.archivedWorkspaces, { repositoryId }),
    enabled: open && count !== undefined,
    placeholderData: keepPreviousData,
    staleTime: 0,
  });
}

/** Restore from the sidebar or Undo. The live workspace row tells us what opened. */
export function useUnarchiveWorkspace() {
  const queryClient = useQueryClient();
  const runtime = useRuntimeClient();

  return useMutation({
    mutationFn: (workspaceId: string) =>
      runtime.call(api.updateWorkspace, { workspaceId, state: "ready" }),
    onSuccess: (_data, workspaceId) => {
      track("workspace_unarchived", { workspace_id: workspaceId });
      void queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.archived.all });
    },
    onError: (error) => toast.error(getErrorMessage(error)),
  });
}

/**
 * Fetch effective project environment and Run commands for a workspace.
 * File changes invalidate this query. The direct cloud chat has no backend
 * command runner; its environment settings use the cloud settings API.
 */
export function useProjectEnvironment(workspaceId: string | null) {
  return useQuery({
    queryKey: queryKeys.workspaces.environment(workspaceId || ""),
    queryFn: () => call(api.workspaceEnvironment, { workspaceId: workspaceId! }),
    enabled: !!workspaceId && !isCloudDirectWebMode(),
    staleTime: Infinity,
  });
}
