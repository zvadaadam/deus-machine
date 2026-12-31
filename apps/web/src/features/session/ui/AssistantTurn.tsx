import { memo, useMemo, useState, type ReactElement } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { BotAskRow } from "@shared/api/bots";
import { stepTurnId } from "@shared/person-step";
import type { PaginatedMessages } from "@shared/types/session";
import { queryKeys } from "@/shared/api/queryKeys";
import type { Message, SessionTurn } from "@/shared/types";
import type { ChatView } from "@/features/settings/lib/chatView";
import { useIntegrations } from "@/features/customize/api/integrations.queries";
import { useSession } from "../context";
import { failedApp, failedServer } from "../lib/personStep";
import { getTurnFooterData } from "./utils";
import { turnStopNotice } from "../lib/chatTimeline";
import { assistantTurnContent, staysAtEnd, turnFold } from "../lib/assistantTurnContent";
import { useTranscriptFold } from "../lib/openChat";
import { formatTurnDurationLabel } from "./utils/formatTurnDurationLabel";
import { PartsRenderer } from "./blocks/PartsRenderer";
import { AnimatePresence } from "framer-motion";
import { Collapse } from "@/components/ui/collapse";
import { TurnFooter, TurnFooterSlot } from "./TurnFooter";
import { Square, TriangleAlert } from "lucide-react";

interface AssistantTurnProps {
  rowId: string;
  onOpenWorked?: () => void;
  view: ChatView;
  messages: Message[];
  turn?: SessionTurn;
  footerGroups?: Message[][];
  ended: boolean;
  streaming: boolean;
  agentMessages?: boolean;
  /** The current reply keeps its slot when a disconnect or error clears progress before its end. */
  progressSlot?: ReactElement;
  startedAt?: string | null;
  /** The chat's error card, which says why this turn failed in place of its notice. */
  failure?: ReactElement;
  /** The bots this turn asked, for its "Asked" chips. */
  asks?: readonly BotAskRow[];
}

type TurnProps = AssistantTurnProps & { parts: NonNullable<Message["parts"]> };

export const AssistantTurn = memo(function AssistantTurn(props: AssistantTurnProps) {
  const { messages } = props;
  const parts = useMemo(() => messages.flatMap((message) => message.parts ?? []), [messages]);
  // Keep the catalog out of the streaming path unless a server actually failed.
  if (parts.some(failedServer)) return <FailedCallTurn {...props} parts={parts} />;
  return <Turn {...props} parts={parts} />;
});

function FailedCallTurn(props: TurnProps) {
  const { cloud, sessionId } = useSession();
  const { data } = useIntegrations({ enabled: !cloud });
  const client = useQueryClient();
  // The reply identifies an old step after a reload. Until it arrives, keep the
  // step this turn showed, even if the account becomes ready in another window.
  const [shown, setShown] = useState(() => new Map<string, string>());
  let appSteps = shown;
  if (!cloud && data) {
    const page = client.getQueryData<PaginatedMessages>(queryKeys.sessions.messages(sessionId));
    for (const part of props.parts) {
      if (shown.has(part.id)) continue;
      const server = failedServer(part);
      if (!server) continue;
      const reply = stepTurnId(part.id);
      const answered = page?.messages.some((m) => m.role === "user" && m.turn_id === reply);
      const view = failedApp(data.apps, server, props.turn?.execution?.harness, answered);
      if (!view || [...appSteps.values()].includes(view.app.id)) continue;
      if (appSteps === shown) appSteps = new Map(shown);
      appSteps.set(part.id, view.app.id);
    }
  }
  if (appSteps !== shown) setShown(appSteps);
  return <Turn {...props} appSteps={appSteps} />;
}

function Turn({
  rowId,
  onOpenWorked,
  parts,
  appSteps,
  view,
  turn,
  footerGroups,
  ended,
  streaming,
  agentMessages,
  progressSlot,
  startedAt,
  failure,
  asks,
}: TurnProps & { appSteps?: ReadonlyMap<string, string> }) {
  const footer = useMemo(
    () => footerGroups && getTurnFooterData(footerGroups, startedAt, turn),
    [footerGroups, startedAt, turn]
  );
  const bubbles = view === "bubbles";
  const condensed = bubbles && !ended && !!agentMessages;
  const rows = useMemo(
    () => assistantTurnContent(parts, { condensed, asks: bubbles, appSteps }),
    [parts, condensed, bubbles, appSteps]
  );
  const stays = useMemo(
    () => (ended ? staysAtEnd(parts, appSteps) : null),
    [parts, ended, appSteps]
  );
  const fold = bubbles ? turnFold(parts, rows, stays) : undefined;
  const hasWorkedLine = fold === "worked";
  // A turn that only asked bots folds under its "Asked" line, its footer included.
  const [foldOpen] = useTranscriptFold("worked", rowId);
  const showFooter = fold !== "asked" || foldOpen;
  const workedTime =
    hasWorkedLine && footerGroups?.length === 1 && footer?.durationMs != null
      ? formatTurnDurationLabel(footer.durationMs)
      : null;
  const workedLabel = workedTime ? `Worked for ${workedTime}` : "Worked";
  const cancelled = turn?.stopReason === "cancelled";
  const notice = cancelled ? "Response stopped" : turnStopNotice(turn?.stopReason);
  const NoticeIcon = cancelled ? Square : TriangleAlert;
  return (
    <div
      className="assistant-turn flex w-full min-w-0 flex-col"
      style={{ contain: "layout style" }}
    >
      <PartsRenderer
        rowId={rowId}
        onOpenWorked={onOpenWorked}
        parts={parts}
        rows={rows}
        stays={stays}
        bubbles={bubbles}
        ended={ended}
        streaming={streaming}
        workedLabel={hasWorkedLine ? workedLabel : undefined}
        askedFold={fold === "asked"}
        asks={asks}
      />
      <AnimatePresence initial={false}>
        {footer && (failure || notice) && (
          <Collapse key="notice" className="px-2">
            {failure ?? (
              <div className="bg-warning/10 flex w-fit items-center gap-2 rounded-lg px-3 py-2">
                <NoticeIcon
                  className={`text-warning size-3.5 shrink-0 ${cancelled ? "fill-current" : ""}`}
                />
                <span className="text-warning text-sm font-medium">{notice}</span>
              </div>
            )}
          </Collapse>
        )}
      </AnimatePresence>
      {footer
        ? showFooter && (
            <TurnFooterSlot>
              <TurnFooter {...footer} workedTime={workedTime} />
            </TurnFooterSlot>
          )
        : progressSlot}
    </div>
  );
}
