// The bots reads: the bots folder and what one bot keeps, a chat's asks with the turns that
// asked them and carried their answers; and opening a bot's chat.
import { useEffect } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { api } from "@shared/api";
import type { BotAskRow } from "@shared/api/bots";
import { openChat } from "@/features/session/lib/openChat";
import { native } from "@/platform";
import { call } from "@/platform/ws";
import { queryKeys } from "@/shared/api/queryKeys";
import { useQuerySubscription } from "@/shared/hooks/useQuerySubscription";
import { useExperimentalFeature } from "@/shared/hooks/useExperimentalFeature";

const NONE: never[] = [];

/** The bots read; only what a caller reads of it re-renders that caller. */
function useBotsQuery() {
  const enabled = useExperimentalFeature("bots");
  const queryKey = queryKeys.bots;
  useQuerySubscription(api.bots, { queryKey, params: {}, enabled });
  const query = useQuery({
    queryKey,
    queryFn: () => call(api.bots, {}),
    enabled,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  const { refetch } = query;
  // The exception to "the socket keeps it fresh": the backend pushes this read when a bot's chat
  // changes its folder, but the person edits BOT.md in another app; coming back reads it. The
  // desktop window stays visible meanwhile, so it is its focus that says so. One read for all.
  useEffect(
    () =>
      enabled ? native.window.onFocus(() => void refetch({ cancelRefetch: false })) : undefined,
    [enabled, refetch]
  );
  return { enabled, query };
}

/** The bots folder: where it is, its bots, and its folders that are not bots and why. */
export function useBotsFolder() {
  const { enabled, query } = useBotsQuery();
  return enabled ? query.data : undefined;
}

/** The person's bots; none while the Bots setting is off. */
export const useBots = () => useBotsFolder()?.bots ?? NONE;

/**
 * One folder in the bots folder: its BOT.md, notes and history, read again each time the bots
 * read arrives (a bot's chat committed a change, or the window came back from an edit elsewhere).
 */
export function useBotDetail(slug: string) {
  const arrived = useBotsQuery().query.dataUpdatedAt;
  return useQuery({
    queryKey: queryKeys.botDetail(slug, arrived),
    queryFn: () => call(api.botDetail, { slug }),
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    placeholderData: keepPreviousData,
    retry: false,
  });
}

/** What one commit in a bot's folder changed; a commit never changes, so it is read once. */
export const useBotChange = (slug: string, hash: string) =>
  useQuery({
    queryKey: queryKeys.botChange(slug, hash),
    queryFn: () => call(api.botChange, { slug, hash }),
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    retry: false,
  });

/**
 * Whether a chat can ask bots, and its asks; read only while `enabled`, nothing otherwise (a
 * cached read included). Undefined until read, null when the read failed.
 */
export function useChatBots(sessionId: string, enabled: boolean) {
  const queryKey = queryKeys.sessions.chatBots(sessionId);
  const params = { sessionId };
  useQuerySubscription(api.chatBots, { queryKey, params, enabled });
  const { data, isError } = useQuery({
    queryKey,
    queryFn: () => call(api.chatBots, params),
    enabled,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  if (!enabled) return undefined;
  return data ?? (isError ? null : undefined);
}

/** A chat's asks by one of their turns: the turn that asked, or the one that carried the answers. */
export function asksBy(
  asks: readonly BotAskRow[] | undefined,
  turn: "askerTurnId" | "answersTurnId"
): ReadonlyMap<string, BotAskRow[]> | undefined {
  if (!asks) return undefined;
  const byTurn = new Map<string, BotAskRow[]>();
  for (const ask of asks) {
    const id = ask[turn];
    if (id) byTurn.set(id, [...(byTurn.get(id) ?? []), ask]);
  }
  return byTurn;
}

/** Open a bot's chat in a workspace as a tab, as its chips do: the one its asks use, made on first use. */
export const openBotChat = (workspaceId: string, slug: string) =>
  call(api.openBotChat, { workspaceId, slug }).then(({ sessionId }) =>
    openChat(workspaceId, sessionId)
  );
