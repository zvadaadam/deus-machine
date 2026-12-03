import { memo, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Part, UnknownPart } from "@shared/protocol-types";
import type { TurnBlock } from "../../lib/assistantTurnContent";
import { extractChatResources } from "../../lib/chatResources";
import { useSession } from "../../context";
import { useTranscriptFold } from "../../lib/openChat";
import { ActivityButton, TurnStatsHeader } from "../TurnStatsHeader";
import { PartBlock } from "./PartBlock";
import { ChatResourceCards } from "./ChatResourceCards";
import { AskLine, homeCalls } from "@/features/bots/BotLines";
import { askLineWord } from "@/features/bots/askLine";
import type { BotAskRow } from "@shared/api/bots";

interface PartsRendererProps {
  rowId?: string;
  parts: Array<Part | UnknownPart>;
  rows: TurnBlock[];
  stays?: Set<string> | null;
  bubbles?: boolean;
  ended?: boolean;
  streaming?: boolean;
  workedLabel?: string;
  /** A turn that only asked bots: its "Asked" line is the fold. */
  askedFold?: boolean;
  /** The bots this turn asked, for its "Asked" chips. */
  asks?: readonly BotAskRow[];
  onOpenWorked?: () => void;
}

export const PartsRenderer = memo(function PartsRenderer({
  rowId,
  parts,
  rows,
  stays,
  bubbles = false,
  streaming = false,
  ended,
  workedLabel,
  askedFold = false,
  asks,
  onOpenWorked,
}: PartsRendererProps) {
  const { workspacePath } = useSession();
  const id = useId();
  const worked = useRef<HTMLButtonElement>(null);
  const [open, toggle] = useTranscriptFold("worked", rowId);
  const visibleIds = bubbles && !open ? stays : null;
  const resources = useMemo(
    () =>
      extractChatResources({
        parts: parts.filter((part): part is Part => !("raw" in part)),
        isComplete: !streaming,
        workspacePath,
      }),
    [parts, streaming, workspacePath]
  );
  const visible = visibleIds ? rows.filter((row) => visibleIds.has(row.id)) : rows;
  // A previously ended turn only needs its closed rows after the first expansion.
  // Once displayed (including while live or in Full run), keep their nodes.
  const [mountedAll, setMountedAll] = useState(!visibleIds);
  if (!mountedAll && !visibleIds) setMountedAll(true);
  const mounted = mountedAll ? rows : visible;
  useLayoutEffect(() => {
    if (!visibleIds) return;
    const row = document.activeElement?.closest("[inert]");
    if (row && document.getElementById(id)?.contains(row)) {
      worked.current?.focus({ preventScroll: true });
    }
  }, [visibleIds, id]);
  let nextVisible = 0;
  const onToggle = () => {
    if (!open) onOpenWorked?.();
    toggle();
  };
  // Folded, the line names every bot the turn asked, from all its asks rows (reasoning between
  // two calls makes two rows).
  const asked = rows.flatMap((row) => (row.type === "asks" ? row.parts : []));
  // Each asks row's place among the turn's asks: a home's chips are its asks in call order. The
  // count restarts in the part of a turn after a steer, which is drawn on its own.
  let calls = 0;
  const asksBefore = new Map<string, number>();
  for (const row of rows)
    if (row.type === "asks") {
      asksBefore.set(row.id, calls);
      calls += homeCalls(row.parts);
    }
  return (
    <>
      {workedLabel && (
        <div className="fold-row" data-closed={mountedAll ? false : undefined}>
          <div className="min-h-0 overflow-clip">
            <ActivityButton
              buttonRef={worked}
              controls={id}
              expanded={open}
              onToggle={onToggle}
              label={workedLabel}
            />
          </div>
        </div>
      )}
      {askedFold && asked.length > 0 && (
        <AskLine
          parts={asked}
          asks={asks}
          lead={
            <ActivityButton
              buttonRef={worked}
              label={askLineWord(asked)}
              className="text-text-secondary w-auto p-0 opacity-100"
              controls={id}
              expanded={open}
              onToggle={onToggle}
            />
          }
        />
      )}
      <div id={id}>
        {mounted.map((row) => {
          const kept = stays?.has(row.id);
          const closed = !!visibleIds && !kept;
          const bubble =
            bubbles && row.type === "text"
              ? {
                  previous: !closed && visible[nextVisible - 1]?.type === "text",
                  next: !closed && visible[nextVisible + 1]?.type === "text",
                }
              : undefined;
          if (!closed) nextVisible++;
          return (
            <div
              key={row.id}
              className={`fold-row min-w-0 ${bubble ? "agent-words -ml-1" : ""}`}
              aria-live={kept === false ? "off" : undefined}
              data-closed={bubbles && ended && mountedAll ? closed : undefined}
              {...(closed ? { inert: "" } : {})}
            >
              <div className="min-h-0 min-w-0 overflow-clip after:block after:h-1">
                {row.type === "typing" ? (
                  <p role="status" className="text-muted-foreground px-2 py-1.5 text-sm">
                    Typing…
                  </p>
                ) : row.type === "asks" ? (
                  askedFold ? (
                    row.parts.map((part) => <PartBlock key={part.id} part={part} />)
                  ) : (
                    <AskLine parts={row.parts} asks={asks} before={asksBefore.get(row.id)} />
                  )
                ) : row.type === "activity" ? (
                  <TurnStatsHeader rowId={row.id} parts={row.parts} streaming={ended === false} />
                ) : (
                  <PartBlock
                    part={row}
                    bubble={bubble}
                    isStreaming={streaming && row.id === rows.at(-1)?.id}
                  />
                )}
              </div>
            </div>
          );
        })}
      </div>
      <ChatResourceCards resources={resources} />
    </>
  );
});
