// The bots reads a chat follows: the person's bots, and a chat's asks with the turns that
// asked them and carried their answers; and opening a bot's chat.
import { useQuery } from "@tanstack/react-query";
import { api } from "@shared/api";
import type { BotAskRow } from "@shared/api/bots";
import { openChat } from "@/features/session/lib/openChat";
import { call } from "@/platform/ws";
import { queryKeys } from "@/shared/api/queryKeys";
import { useQuerySubscription } from "@/shared/hooks/useQuerySubscription";
import { useExperimentalFeature } from "@/shared/hooks/useExperimentalFeature";

const NONE: never[] = [];

/** The person's bots; none while the Bots setting is off. */
export function useBots() {
  const enabled = useExperimentalFeature("bots");
  const queryKey = queryKeys.bots;
  useQuerySubscription(api.bots, { queryKey, params: {}, enabled });
  const { data } = useQuery({
    queryKey,
    queryFn: () => call(api.bots, {}),
    enabled,
    staleTime: Infinity,
    // The exception to "the socket keeps it fresh": the backend pushes this read when a bot's
    // chat changes its folder, but the person edits BOT.md in another app; coming back reads it.
    refetchOnWindowFocus: "always",
  });
  return enabled ? (data ?? NONE) : NONE;
}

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
