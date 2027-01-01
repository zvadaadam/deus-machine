/**
 * Settings Query Hooks
 * TanStack Query hooks for settings management
 */

import {
  useQuery,
  useMutation,
  useMutationState,
  useQueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { toast } from "sonner";
import type { AgentAuthAnswer, HarnessCliProgress } from "@shared/agent-auth";
import { agentReadiness } from "@shared/agent-readiness";
import { api } from "@shared/api";
import type { InputOf } from "@shared/api/op";
import type { Settings } from "@shared/types/settings";
import { call } from "@/platform/ws";
import { isCloudDirectWebMode } from "@/shared/config/webDirectMode";
import { useQuerySubscription } from "@/shared/hooks/useQuerySubscription";
import { useStream } from "@/shared/hooks/useStream";
import { queryKeys } from "@/shared/api/queryKeys";
import { getAgentLabel } from "@/shared/agents";
import { track } from "@/platform/analytics";
import { reconcileAgentInstalls, reportInstallProgress } from "../lib/local-agent-installs";
import { DEFAULT_THINKING_LEVEL } from "@shared/models";
import { readThinkingLevel, type ThinkingLevel } from "@shared/protocol";
import { writeWebDirectChatView, type ChatView } from "../lib/chatView";

export function useSettings() {
  useQuerySubscription(api.settings, {
    queryKey: queryKeys.settings.all,
    enabled: !isCloudDirectWebMode(),
  });
  return useQuery({
    queryKey: queryKeys.settings.all,
    queryFn: () => call(api.settings),
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
}

const agentAuthQuery = {
  queryKey: queryKeys.settings.agentAuth,
  queryFn: () => call(api.agentAuth),
  staleTime: 60_000,
};

/** Each local agent's CLI and login, and the sign-ins under way. */
export function useAgentAuth(enabled = true) {
  return useQuery({ ...agentAuthQuery, enabled });
}

/** A working chat follows its own install without starting a login check. */
export function useAgentInstall(harness: string | null) {
  return useQuery({
    ...agentAuthQuery,
    enabled: false,
    select: (answer) => {
      if (!harness) return;
      const agent = agentReadiness(answer, harness);
      if (agent.state !== "unknown" || agent.status !== "installing") return;
      return { label: getAgentLabel(harness), percent: agent.percent };
    },
  }).data;
}

/** An install's progress, as the CLI it makes ready (a missed one is read again at its end). */
function withProgress(answer: AgentAuthAnswer, progress: HarnessCliProgress): AgentAuthAnswer {
  const state =
    progress.phase === "ready" ? "ready" : progress.phase === "failed" ? "failed" : "installing";
  return {
    ...answer,
    clis: answer.clis.map((cli) =>
      cli.harness === progress.harness
        ? {
            harness: cli.harness,
            state,
            version: progress.version || cli.version,
            receivedBytes: progress.receivedBytes,
            ...(progress.totalBytes !== undefined && { totalBytes: progress.totalBytes }),
            ...(progress.error && { error: progress.error }),
          }
        : cli
    ),
  };
}

/**
 * The thinking level a new chat starts on: the user's (Settings → AI Providers), else
 * Deus's.
 */
export function useDefaultThinkingLevel(): ThinkingLevel {
  const { data: settings } = useSettings();
  return readThinkingLevel(settings?.default_thinking_level) ?? DEFAULT_THINKING_LEVEL;
}

/**
 * Follows the GitHub CLI and the local agents: a CLI installing (its progress, then the agent's
 * login once it is ready), a login changing, a sign-in ending (and how one
 * failed).
 */
export function useAgentAuthEvents(): void {
  const queryClient = useQueryClient();
  const filter = isCloudDirectWebMode() ? null : {};
  const readAgain = async (queryKey: QueryKey) => {
    const filters = { queryKey };
    // Invalidation alone can reuse a first read started before the login or CLI changed.
    await queryClient.cancelQueries(filters);
    await queryClient.invalidateQueries(filters);
  };
  const readLogin = async () => {
    await readAgain(agentAuthQuery.queryKey);
    // Chat follows the cache without fetching, so a missed install result needs a read.
    const cached = queryClient.getQueryData<AgentAuthAnswer>(agentAuthQuery.queryKey);
    if (cached?.clis.some((cli) => cli.state === "installing"))
      await queryClient.prefetchQuery(agentAuthQuery);
  };
  const readLoginAndModels = () => {
    void readAgain(queryKeys.settings.agentModels);
    void readLogin();
  };
  useStream(
    api.agentCliProgress,
    filter,
    (progress) => {
      const cached = queryClient.setQueryData<AgentAuthAnswer>(agentAuthQuery.queryKey, (answer) =>
        answer ? withProgress(answer, progress) : answer
      );
      reportInstallProgress(queryClient, progress.harness, progress.phase, progress.error);
      if (progress.phase === "ready") readLoginAndModels();
      else if (progress.phase === "failed") void readLogin();
      else if (!cached) void queryClient.prefetchQuery(agentAuthQuery);
    },
    () => {
      readLoginAndModels();
      return reconcileAgentInstalls(queryClient);
    }
  );
  useStream(
    api.agentAuthChanges,
    filter,
    ({ login }) => {
      readLoginAndModels();
      if (login && (login.outcome === "failed" || login.outcome === "expired")) {
        toast.error(login.error ?? "The sign-in didn’t finish");
      }
    },
    readLoginAndModels
  );
  const readGitHub = () => void readAgain(queryKeys.github.ghStatus);
  useStream(api.ghAuthChanges, filter, readGitHub, readGitHub);
}

type SettingWrite = InputOf<typeof api.saveSetting> & { key: keyof Settings };

export function useUpdateSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: [api.saveSetting.name],
    mutationFn: async (setting: SettingWrite) => {
      const { key, value } = setting;
      if (isCloudDirectWebMode() && key === "chat_view") {
        const view: ChatView = value === "full" ? "full" : "bubbles";
        writeWebDirectChatView(view);
        queryClient.setQueryData<Settings>(queryKeys.settings.all, (prev) => ({
          ...prev,
          chat_view: view,
        }));
      } else {
        await call(api.saveSetting, setting);
      }
      track("setting_changed", {
        key,
        value: key === "chat_view" || key === "diff_view_mode" ? String(value) : undefined,
      });
    },
  });
}

/** Saves arrive here in submission order. A settled choice also clears an older pending one. */
export function useEditableSettings() {
  const { data, isLoading } = useSettings();
  const saves = useMutationState({ filters: { mutationKey: [api.saveSetting.name] } });
  const pending: Settings = {};
  for (const { variables, status } of saves) {
    if (!variables) continue;
    const { key, value } = variables as SettingWrite;
    if (status === "pending") Object.assign(pending, { [key]: value });
    else delete pending[key];
  }
  return { settings: { ...data, ...pending }, isLoading };
}
