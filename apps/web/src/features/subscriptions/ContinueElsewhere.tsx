// On a usage limit's card: go on now with another of the agent's subscriptions that has room.
import { ArrowUpRight, ChevronDown } from "lucide-react";
import type { AgentHarness } from "@shared/enums";
import { api } from "@shared/api";
import {
  canRun,
  chatMoves,
  limitsFor,
  terminalLogin,
  type Subscription,
} from "@shared/subscriptions";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { retryInNewChat } from "@/features/session/lib/retryInNewChat";
import { sessionComposerActions } from "@/features/session/store/sessionComposerStore";
import { useNow } from "@/shared/hooks/useNow";
import { call } from "@/platform/ws";
import { useSubscriptions } from "./api";
import { UsageColumns } from "./UsageLine";

/** The one with the most room in its tightest window first. An unreported one goes last. */
function byRoom(model: string | undefined, now: number) {
  const tightest = (entry: Subscription) => {
    const limits = limitsFor(entry, model, now);
    return limits.length ? Math.max(...limits.map((limit) => limit.usedPercent)) : 100;
  };
  return (a: Subscription, b: Subscription) => tightest(a) - tightest(b);
}

export interface RanOn {
  turnId?: string;
  model?: string;
  subscriptionId?: string | null;
  /** Where a new chat can take over. Absent for a bot's: it has one chat per workspace. */
  workspaceId?: string;
}

/** Goes on in place where the chat can move. Where it is kept on its login, a new chat takes over. */
export function ContinueElsewhere({
  sessionId,
  turnId,
  workspaceId,
  harness,
  model,
  subscriptionId,
  pending,
  run,
}: RanOn & {
  sessionId: string;
  harness?: AgentHarness;
  pending: boolean;
  run: (action: () => Promise<unknown>) => unknown;
}) {
  const now = useNow(60_000);
  const all = useSubscriptions(!!harness);
  if (!harness) return null;
  const moves = chatMoves(harness, subscriptionId);
  const own = subscriptionId ?? terminalLogin(harness);
  if (!moves && !workspaceId) return null;
  const others = all
    .filter((entry) => entry.harness === harness && entry.id !== own)
    .filter((entry) => canRun(entry, model, now))
    .sort(byRoom(model, now));
  const [best] = others;
  if (!best) return null;
  const go = ({ id }: Subscription) =>
    void run(async () => {
      if (!moves && workspaceId) return retryInNewChat(workspaceId, sessionId, id);
      await call(api.continueOnSubscription, { id, sessionId, turnId });
      sessionComposerActions.pickSubscription(sessionId, id);
    });
  return (
    <span className="flex min-w-0">
      <Button
        size="xs"
        disabled={pending}
        title={moves ? undefined : "Opens a new chat that goes on from here"}
        className={others.length > 1 ? "min-w-0 rounded-r-none" : "min-w-0"}
        onClick={() => go(best)}
      >
        <span className="truncate">Continue on {best.name}</span>
        {!moves && <ArrowUpRight className="size-3 opacity-60" />}
      </Button>
      {others.length > 1 && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              size="icon-xs"
              disabled={pending}
              aria-label="Continue on another subscription"
              className="rounded-l-none border-l border-l-current/20"
            >
              <ChevronDown className="size-3" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" collisionPadding={8} className="w-76">
            {others.map((entry) => (
              <DropdownMenuItem
                key={entry.id}
                className="block px-2.5 py-2"
                onSelect={() => go(entry)}
              >
                <span className="block truncate font-medium">{entry.name}</span>
                <UsageColumns subscription={entry} now={now} className="mt-2" />
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </span>
  );
}
