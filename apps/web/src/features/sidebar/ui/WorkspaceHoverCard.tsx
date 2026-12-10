import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { match } from "ts-pattern";
import { Cloud, ClockFading, GitBranch, Laptop, TriangleAlert } from "lucide-react";
import { useQuery } from "@tanstack/react-query";

import { cn } from "@/shared/lib/utils";
import { follow } from "@/platform/ws";
import { isUnknownEvent, type Part, type ToolPart, type UnknownPart } from "@shared/protocol-types";
import { formatTimeAgo } from "@/shared/lib/formatters";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { api } from "@shared/api";
import { call } from "@/platform/ws";
import type { Workspace, DiffStats } from "@/shared/types";
import { useAutomationForWorkspace } from "@/features/automations";
import { useExperimentalFeature } from "@/shared/hooks/useExperimentalFeature";
import { uiActions } from "@/shared/stores/uiStore";
import { SETUP_FAILED } from "@/features/workspace/lib/startState";
import { prTargetBranch } from "@/features/workspace/lib/prState";
import type { DisplayStatus } from "../lib/status";
import { getWorkspaceSecondaryText } from "../lib/utils";
import { getWorkspaceDisplayName } from "@shared/lib/workspace-name";
import { WorkspaceGitIcon, derivePrLifecycle, gitLifecycleLabel } from "./WorkspaceGitIcon";

/** Compact human label for the PR chip — PR fields only, so a manual
 * backlog/canceled workflow override never hides an existing PR. */
function prChipLabel(workspace: Workspace): string | null {
  if (!workspace.pr_number) return null;
  const label = gitLifecycleLabel(workspace, derivePrLifecycle(workspace));
  return label ? `#${workspace.pr_number} ${label}` : null;
}

function toolLabel(part: ToolPart): string {
  const detail = part.title ?? (part.state.status === "in_progress" ? part.state.title : undefined);
  return detail ? `${part.toolName} · ${detail}` : part.toolName;
}

function isInFlight(part: Part | UnknownPart): part is ToolPart {
  if ("raw" in part || part.type !== "tool") return false;
  return part.state.status === "in_progress" || part.state.status === "pending";
}

/**
 * Live tool label: the running-tool map is seeded from a one-shot fetch and
 * kept current by the chat's part events, followed while the card is open
 * — no polling. Snapshot seeding reconciles against completions that
 * arrived first, so a card opened mid-turn with parallel tools stays correct
 * when one of them finishes.
 */
function useLiveTool(sessionId: string): string | null {
  const { data } = useQuery({
    // Isolated key — never the shared sessions.messages cache, whose live
    // streaming state must not be overwritten with DB snapshots.
    queryKey: ["sidebar", "live-activity", sessionId],
    queryFn: () => call(api.messages, { sessionId, limit: 5 }),
    staleTime: 15_000,
    gcTime: 10_000,
    refetchOnWindowFocus: false,
  });

  const [prevSessionId, setPrevSessionId] = useState(sessionId);
  const [liveEvents, setLiveEvents] = useState<{
    running: ReadonlyMap<string, string>;
    completed: ReadonlySet<string>;
  }>(() => ({ running: new Map(), completed: new Set() }));

  if (prevSessionId !== sessionId) {
    setPrevSessionId(sessionId);
    setLiveEvents({ running: new Map(), completed: new Set() });
  }

  useEffect(() => {
    let active = true;
    const stop = follow(api.sessionEvents, { sessionId }, (update) => {
      if (!active || update.type !== "event") return;
      const event = update.envelope.event;
      if (isUnknownEvent(event)) return;
      if (event.type !== "message.part" || event.part.type !== "tool") return;

      const part = event.part;
      const partId = part.id;
      const inFlight = isInFlight(part);
      const nextLabel = inFlight ? toolLabel(part) : null;
      setLiveEvents((prev) => {
        const running = new Map(prev.running);
        const completed = new Set(prev.completed);
        if (inFlight && nextLabel !== null) {
          completed.delete(partId);
          running.set(partId, nextLabel);
        } else {
          running.delete(partId);
          completed.add(partId);
        }
        return { running, completed };
      });
    });
    return () => {
      active = false;
      stop();
    };
  }, [sessionId]);

  // Reconcile snapshot tools against live completions/updates so parallel tools
  // stay visible when one of them completes, even if the card opened mid-run.
  return useMemo(() => {
    const merged = new Map<string, string>();
    for (const message of data?.messages ?? []) {
      for (const part of message.parts ?? []) {
        if (isInFlight(part) && !liveEvents.completed.has(part.id)) {
          merged.set(part.id, toolLabel(part));
        }
      }
    }
    for (const [partId, label] of liveEvents.running) {
      merged.delete(partId);
      merged.set(partId, label);
    }
    return Array.from(merged.values()).pop() ?? null;
  }, [data, liveEvents]);
}

/** Rendered only while the card is open — one event subscription per open card. */
function LiveActivityLine({ sessionId }: { sessionId: string }) {
  const liveTool = useLiveTool(sessionId);
  if (!liveTool) return null;

  return (
    <div className="bg-bg-base flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1.5">
      <span className="bg-accent-green h-[5px] w-[5px] shrink-0 animate-pulse rounded-full motion-reduce:animate-none" />
      <span className="text-text-tertiary text-2xs truncate font-mono">{liveTool}</span>
    </div>
  );
}

interface WorkspaceHoverCardProps {
  hidePreview: boolean;
  isActive?: boolean;
  workspace: Workspace;
  displayStatus: DisplayStatus;
  workingChatId?: string;
  diffStats?: DiffStats;
  /** Live working duration, already formatted (e.g. "4:29"). */
  workingDuration?: string | null;
  children: React.ReactNode;
}

/** At most one workspace hover card may be open at a time. */
let activeHoverCard: { token: symbol; close: () => void } | null = null;

function closeOtherHoverCards(close: () => void) {
  if (activeHoverCard && activeHoverCard.close !== close) {
    activeHoverCard.close();
  }
}

function claimActiveHoverCard(close: () => void): symbol {
  closeOtherHoverCards(close);
  const token = Symbol("workspace-hover-card");
  activeHoverCard = { token, close };
  return token;
}

function releaseActiveHoverCard(token: symbol) {
  if (activeHoverCard?.token === token) {
    activeHoverCard = null;
  }
}

/**
 * Workspace preview card — opens 500ms after hovering a sidebar row.
 *
 * Anatomy (see design/sidebar-redesign.pen, "Hover card" board):
 * slug + title · live tool-call line while the agent works · chips for
 * PR state, CI, and diff · footer with branch → target and last activity.
 * Read-only: clicking anywhere still just opens the workspace.
 */
export function WorkspaceHoverCard({
  hidePreview,
  isActive = false,
  workspace,
  displayStatus,
  workingChatId,
  diffStats,
  workingDuration,
  children,
}: WorkspaceHoverCardProps) {
  const [open, setOpen] = useState(false);
  const [prevHidePreview, setPrevHidePreview] = useState(hidePreview);
  const [prevActive, setPrevActive] = useState(isActive);
  const pointerInsideRef = useRef(false);
  const suppressedUntilLeaveRef = useRef(false);
  const wasActiveRef = useRef(isActive);

  const closeSelf = useCallback(() => {
    setOpen(false);
  }, []);

  if (hidePreview !== prevHidePreview) {
    setPrevHidePreview(hidePreview);
    if (hidePreview) setOpen(false);
  }

  if (isActive !== prevActive) {
    setPrevActive(isActive);
    if (isActive) setOpen(false);
  }

  useEffect(() => {
    if (isActive && !wasActiveRef.current && pointerInsideRef.current) {
      suppressedUntilLeaveRef.current = true;
    }
    wasActiveRef.current = isActive;
  }, [isActive]);

  const isOpen = open && !hidePreview;

  useEffect(() => {
    if (!isOpen) return;
    const token = claimActiveHoverCard(closeSelf);
    return () => releaseActiveHoverCard(token);
  }, [isOpen, closeSelf]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      if (hidePreview || suppressedUntilLeaveRef.current || !pointerInsideRef.current) return;
      closeOtherHoverCards(closeSelf);
      setOpen(true);
      return;
    }
    setOpen(false);
  };

  const dismissOnPointerDown = () => {
    pointerInsideRef.current = true;
    suppressedUntilLeaveRef.current = true;
    setOpen(false);
  };

  const dismissOnClick = () => {
    if (pointerInsideRef.current) suppressedUntilLeaveRef.current = true;
    setOpen(false);
  };

  const displayName = getWorkspaceDisplayName(workspace);
  const secondaryText = getWorkspaceSecondaryText(workspace);
  // Provenance + where the files live — the two facts the row can't fit.
  const automation = useAutomationForWorkspace(workspace.id);
  const automationsEnabled = useExperimentalFeature("experimental_automations");
  const isCloud = workspace.kind === "cloud";

  const prLabel = prChipLabel(workspace);
  const showCi =
    workspace.pr_state === "open" &&
    !!workspace.pr_ci_status &&
    workspace.pr_ci_status !== "unknown";
  const additions = diffStats?.additions ?? 0;
  const deletions = diffStats?.deletions ?? 0;
  const hasChanges = additions > 0 || deletions > 0;

  const branch = workspace.git_branch;
  const targetBranch = prTargetBranch(workspace);
  const timeText = workingDuration ?? formatTimeAgo(workspace.updated_at);

  return (
    <HoverCard open={isOpen} onOpenChange={handleOpenChange} openDelay={500} closeDelay={100}>
      <HoverCardTrigger
        asChild
        onPointerEnter={() => {
          pointerInsideRef.current = true;
        }}
        onPointerDownCapture={dismissOnPointerDown}
        onClickCapture={dismissOnClick}
        onPointerLeave={() => {
          pointerInsideRef.current = false;
          suppressedUntilLeaveRef.current = false;
        }}
      >
        {children}
      </HoverCardTrigger>
      {!hidePreview && (
        <HoverCardContent side="right" collisionPadding={12} className="flex w-64 flex-col gap-2">
          {/* Head: identity + state icon */}
          <div className="flex items-center gap-2">
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              {secondaryText && <span className="text-text-muted text-2xs">{secondaryText}</span>}
              <span className="text-text-primary truncate text-base font-semibold">
                {displayName}
              </span>
            </div>
            <WorkspaceGitIcon
              workspace={workspace}
              displayStatus={displayStatus}
              working={!!workingChatId}
            />
          </div>

          {/* Context: where it runs · what created it */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="bg-bg-raised text-text-secondary text-2xs flex items-center gap-1 rounded-full px-2 py-0.5 font-medium">
              {isCloud ? (
                <>
                  <Cloud className="h-2.5 w-2.5" /> Runs in Deus Cloud
                </>
              ) : (
                <>
                  <Laptop className="h-2.5 w-2.5" /> Runs locally
                </>
              )}
            </span>
            {workspace.setup_status === "failed" && (
              <span className="bg-warning/10 text-warning text-2xs flex items-center gap-1 rounded-full px-2 py-0.5 font-medium">
                <TriangleAlert className="h-2.5 w-2.5" /> {SETUP_FAILED}
              </span>
            )}
            {automation &&
              (automationsEnabled ? (
                <button
                  type="button"
                  title={`Triggered by the "${automation.name}" automation — click for its runs`}
                  onClick={(e) => {
                    e.stopPropagation();
                    uiActions.openAutomations(automation.id);
                  }}
                  className="control-interaction bg-bg-raised text-text-secondary hover:text-text-primary text-2xs flex min-w-0 items-center gap-1 rounded-full px-2 py-0.5 font-medium"
                >
                  <ClockFading className="h-2.5 w-2.5 shrink-0" />
                  <span className="truncate">Automation · {automation.name}</span>
                </button>
              ) : (
                <span
                  title={`Triggered by the "${automation.name}" automation`}
                  className="bg-bg-raised text-text-secondary text-2xs flex min-w-0 items-center gap-1 rounded-full px-2 py-0.5 font-medium"
                >
                  <ClockFading className="h-2.5 w-2.5 shrink-0" />
                  <span className="truncate">Automation · {automation.name}</span>
                </span>
              ))}
          </div>

          {workingChatId && <LiveActivityLine sessionId={workingChatId} />}

          {/* Chips: PR · CI · diff */}
          {(prLabel || showCi || hasChanges) && (
            <div className="flex flex-wrap items-center gap-1.5">
              {prLabel && (
                <span className="bg-bg-raised text-text-secondary text-2xs rounded-full px-2 py-0.5 font-medium">
                  {prLabel}
                </span>
              )}
              {showCi && (
                <span className="bg-bg-raised text-text-secondary text-2xs flex items-center gap-1.5 rounded-full px-2 py-0.5 font-medium">
                  <span
                    className={cn(
                      "h-1.5 w-1.5 rounded-full",
                      match(workspace.pr_ci_status)
                        .with("passing", () => "bg-accent-green")
                        .with("failing", () => "bg-accent-red")
                        .otherwise(() => "bg-accent-gold")
                    )}
                  />
                  CI
                </span>
              )}
              {hasChanges && (
                <span className="bg-bg-raised text-2xs rounded-full px-2 py-0.5 font-medium">
                  {additions > 0 && <span className="text-accent-green">+{additions}</span>}
                  {additions > 0 && deletions > 0 && " "}
                  {deletions > 0 && <span className="text-accent-red">−{deletions}</span>}
                </span>
              )}
            </div>
          )}

          {/* Footer: branch → target · time */}
          <div className="flex items-center justify-between gap-2">
            {branch ? (
              <span className="flex min-w-0 items-center gap-1">
                <GitBranch className="text-text-disabled h-2.5 w-2.5 shrink-0" />
                <span className="text-text-muted text-2xs truncate font-mono">
                  {branch} → {targetBranch}
                </span>
              </span>
            ) : (
              <span />
            )}
            <span className="text-text-disabled text-2xs shrink-0">{timeText}</span>
          </div>
        </HoverCardContent>
      )}
    </HoverCard>
  );
}
