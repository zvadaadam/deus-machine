import type { CloudPresence } from "../lib/cloudPresence";
import { locationOf } from "@/features/sidebar/lib/location";
import { useState, useEffect, useMemo, useRef, type ReactNode } from "react";
import {
  ArrowUpRight,
  ChevronDown,
  PanelLeft,
  Loader2,
  Check,
  Cloud as CloudIcon,
  CloudOff,
  ClockFading,
} from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useSidebar } from "@/components/ui/sidebar";
import { cn } from "@/shared/lib/utils";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { copyWorkspaceLink, currentChatLink, useHasWorkspaceChat } from "../lib/workspaceAddress";
import { CopyIcon } from "@/components/ui/copy-icon";
import { AnimatedTitle } from "@/components/ui/animated-title";
import { isCloudDirectWebMode } from "@/shared/config/webDirectMode";
import { native } from "@/platform";
import type { InstalledApp } from "@/platform";
import { track } from "@/platform/analytics";
import type { SetupStatus } from "@/shared/types";
import type { WorkspaceKind, WorkspaceStatus } from "@shared/enums";
import type { ProjectTask } from "@shared/types/project-environment";
import { CoordinatorMark } from "./CoordinatorRole";
import { HeaderRunButton } from "./HeaderRunButton";
import { WorkspaceSetupStatus } from "./WorkspaceSetupStatus";
import { useUnreadStore } from "@/features/session/store/unreadStore";
import { WORKFLOW_STATUS_CONFIG, workspaceRowStatus } from "@/features/sidebar/lib/status";
import { WorkflowStatusIcon } from "@/features/sidebar/ui/WorkflowStatusIcon";
import { WorkspaceGitIcon, workspaceGitTooltip } from "@/features/sidebar/ui/WorkspaceGitIcon";
import { WorkspaceStatusMenu } from "@/features/sidebar/ui/WorkspaceStatusMenu";
import type { Workspace } from "../types";
import { AppIcon, groupAppsByCategory } from "@/shared/lib/appIcons";
import { useLastOpenInApp } from "@/shared/hooks/useLastOpenInApp";
import { uiActions } from "@/shared/stores/uiStore";
import { BotMark } from "@/features/bots/BotTile";

interface WorkspaceHeaderProps {
  workspace: Workspace;
  workspaceId: string;
  repositoryId: string;
  trailingActions?: ReactNode;
  title?: string;
  coordinator?: boolean;
  repositoryName?: string;
  branch?: string;
  /** The workspace's folder on this computer (`localFolder`): the Open button opens it. */
  workspacePath?: string;
  setupStatus?: SetupStatus;
  setupError?: string | null;
  setupErrorDetail?: string | null;
  onSendAgentMessage?: (text: string) => void;
  workspaceStatus?: WorkspaceStatus;
  onStatusChange?: (status: WorkspaceStatus) => void;
  tasks?: ProjectTask[];
  onRunTask?: (taskName: string) => void;
  /** Where the files live — 'cloud' renders the sandbox chip. */
  kind?: WorkspaceKind;
  cloudPresence?: CloudPresence;
  /** Cloud only: manual unpause (the chip is the wake affordance — no separate button). */
  onCloudWake?: () => void;
  /** Compact mode for mobile -- always show hamburger, hide Open button, tighter truncation */
  mobile?: boolean;
  /** Provenance: this workspace is an automation's held sandbox. */
  automationName?: string;
  /** Opens the automation's detail (run history) in the Automations view. */
  onOpenAutomation?: () => void;
}

/**
 * Workspace title header — sits at the top of the LEFT (chat) panel.
 *
 * The 44px bar keeps Open, run and layout actions beside the workspace identity.
 */
export function WorkspaceHeader({
  workspace,
  workspaceId,
  repositoryId,
  trailingActions,
  title,
  coordinator,
  repositoryName,
  branch,
  workspacePath,
  setupStatus,
  setupError,
  setupErrorDetail,
  onSendAgentMessage,
  workspaceStatus,
  onStatusChange,
  tasks,
  onRunTask,
  kind,
  cloudPresence = "awake",
  onCloudWake,
  mobile,
  automationName,
  onOpenAutomation,
}: WorkspaceHeaderProps) {
  const { state: sidebarState, toggleSidebar } = useSidebar();
  const sidebarCollapsed = sidebarState === "collapsed";
  const showSidebarToggle = sidebarCollapsed || mobile;

  const unread = useUnreadStore((s) => s.unreadSessionIds);
  const activity = useMemo(() => workspaceRowStatus(workspace, unread), [workspace, unread]);
  const gitTooltip = workspaceGitTooltip(workspace, activity);
  const effectiveStatus = workspaceStatus ?? workspace.status;

  const cloudPending = cloudPresence === "waking" || cloudPresence === "provisioning";
  const cloudUnavailable = cloudPresence === "unavailable";
  const cloudFailed = cloudPresence === "error";
  // A bot's home is its own folder: its tile, and no project, branch, git state or task.
  const home = workspace.kind === "home" ? workspace.slug : undefined;
  const subtitle = home ? "" : [repositoryName, branch].filter(Boolean).join(" / ");

  return (
    <div
      data-slot="workspace-header"
      className={cn(
        "group/header drag-region flex h-11 items-center justify-between px-4",
        mobile ? "min-w-0 gap-2" : "flex-shrink-0 gap-4"
      )}
    >
      {/* Left: sidebar toggle + icon + title + repo/branch */}
      <div className="flex min-w-0 items-center gap-[5px] overflow-hidden">
        {showSidebarToggle && (
          <Tooltip delayDuration={200}>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label="Expand sidebar"
                onClick={toggleSidebar}
                className="control-interaction text-text-muted hover:text-text-secondary hover:bg-control-hover active:bg-control-pressed mr-1 -ml-1 flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-lg"
              >
                <PanelLeft className="h-3.5 w-3.5" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <p className="text-xs">Open sidebar</p>
            </TooltipContent>
          </Tooltip>
        )}

        {home ? (
          <BotMark slug={home} />
        ) : (
          <Tooltip delayDuration={200}>
            <TooltipTrigger asChild>
              <span
                data-slot="workspace-header-icon"
                tabIndex={0}
                aria-label={gitTooltip}
                className="focus-visible:ring-ring mr-0.5 flex h-5 w-4 shrink-0 items-center justify-center rounded-sm focus-visible:ring-2 focus-visible:outline-none"
              >
                <WorkspaceGitIcon
                  workspace={workspace}
                  displayStatus={activity.status}
                  working={activity.working}
                  size={14}
                />
              </span>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <p className="text-xs">{gitTooltip}</p>
            </TooltipContent>
          </Tooltip>
        )}

        {title && (
          <span
            className={cn(
              "text-foreground mr-0.5 min-w-0 shrink truncate text-sm font-medium",
              !mobile && "max-w-[200px]"
            )}
          >
            <AnimatedTitle text={title} entityId={workspaceId} />
          </span>
        )}

        {coordinator && <CoordinatorMark />}
        {kind === "cloud" &&
          (cloudPending ? (
            <span className="text-text-muted border-border-secondary mr-0.5 flex flex-shrink-0 items-center gap-1 rounded-full border border-dashed px-1.5 py-px text-[11px] font-medium">
              <Loader2 className="h-3 w-3 animate-spin" />
              {cloudPresence === "provisioning" ? "Setting up" : "Waking"}
            </span>
          ) : cloudPresence === "asleep" || cloudUnavailable ? (
            <Tooltip delayDuration={200}>
              <TooltipTrigger asChild>
                {onCloudWake ? (
                  <button
                    type="button"
                    onClick={onCloudWake}
                    className={cn(
                      "control-interaction border-border-secondary hover:text-text-muted mr-0.5 flex flex-shrink-0 cursor-pointer items-center gap-1 rounded-full border border-dashed px-1.5 py-px text-[11px] font-medium",
                      cloudUnavailable ? "text-text-muted" : "text-text-disabled"
                    )}
                  >
                    <CloudOff className="h-3 w-3" />
                    {cloudUnavailable ? "Unavailable" : "Asleep"}
                  </button>
                ) : (
                  // No wake transport (web-direct): a status, not a control.
                  <span
                    tabIndex={0}
                    className={cn(
                      "border-border-secondary focus-visible:ring-ring mr-0.5 flex flex-shrink-0 items-center gap-1 rounded-full border border-dashed px-1.5 py-px text-[11px] font-medium focus-visible:ring-2 focus-visible:outline-none",
                      cloudUnavailable ? "text-text-muted" : "text-text-disabled"
                    )}
                  >
                    <CloudOff className="h-3 w-3" />
                    {cloudUnavailable ? "Unavailable" : "Asleep"}
                  </span>
                )}
              </TooltipTrigger>
              <TooltipContent side="bottom">
                <p className="text-xs">
                  {cloudUnavailable
                    ? onCloudWake
                      ? "Could not wake the computer — click to try again"
                      : "Computer unavailable — send a message to try again"
                    : onCloudWake
                      ? "Computer asleep — click to wake it, or just send a message"
                      : "Computer asleep — sending a message wakes it"}
                </p>
              </TooltipContent>
            </Tooltip>
          ) : (
            <Tooltip delayDuration={200}>
              <TooltipTrigger asChild>
                <span
                  tabIndex={0}
                  className="text-text-tertiary border-border-secondary focus-visible:ring-ring mr-0.5 flex flex-shrink-0 items-center gap-1 rounded-full border px-1.5 py-px text-[11px] font-medium focus-visible:ring-2 focus-visible:outline-none"
                >
                  {cloudFailed ? (
                    <CloudOff className="h-3 w-3" />
                  ) : (
                    <CloudIcon className="h-3 w-3" />
                  )}
                  {cloudFailed ? "Failed" : "Cloud"}
                </span>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                <p className="text-xs">
                  {cloudFailed
                    ? "Cloud computer failed — check the environment error"
                    : isCloudDirectWebMode()
                      ? "Runs on a cloud computer — files live remotely"
                      : "Runs on a cloud computer — files live remotely; the Changes tab shows the live diff"}
                </p>
              </TooltipContent>
            </Tooltip>
          ))}

        {automationName && (
          <Tooltip delayDuration={200}>
            <TooltipTrigger asChild>
              {onOpenAutomation ? (
                <button
                  type="button"
                  onClick={onOpenAutomation}
                  aria-label={`Automation: ${automationName}`}
                  className="control-interaction text-text-tertiary border-border-secondary hover:text-text-secondary mr-0.5 flex min-w-0 flex-shrink cursor-pointer items-center gap-1 rounded-full border px-1.5 py-px text-[11px] font-medium"
                >
                  <ClockFading className="h-3 w-3 shrink-0" />
                  <span className="truncate">{automationName}</span>
                </button>
              ) : (
                <span
                  tabIndex={0}
                  aria-label={`Automation: ${automationName}`}
                  className="text-text-tertiary border-border-secondary focus-visible:ring-ring mr-0.5 flex min-w-0 flex-shrink items-center gap-1 rounded-full border px-1.5 py-px text-[11px] font-medium focus-visible:ring-2 focus-visible:outline-none"
                >
                  <ClockFading className="h-3 w-3 shrink-0" />
                  <span className="truncate">{automationName}</span>
                </span>
              )}
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <p className="text-xs">
                {onOpenAutomation
                  ? "Runs of this automation land here — click for its run history"
                  : "Runs of this automation land here"}
              </p>
            </TooltipContent>
          </Tooltip>
        )}

        {subtitle && (
          <span
            className={cn(
              "min-w-0 shrink truncate text-sm font-medium",
              !mobile && "max-w-[200px]",
              title ? "text-text-subtle" : "text-foreground"
            )}
            title={subtitle}
          >
            {subtitle}
          </span>
        )}

        <WorkspaceSetupStatus
          workspaceId={workspaceId}
          setupStatus={setupStatus}
          setupError={setupError}
          setupErrorDetail={setupErrorDetail}
          onSendAgentMessage={onSendAgentMessage}
        />

        {!home && onStatusChange && (!mobile || effectiveStatus !== "in-progress") && (
          <WorkspaceStatusMenu currentStatus={effectiveStatus} onStatusChange={onStatusChange}>
            <button
              type="button"
              data-slot="workspace-status-trigger"
              aria-label={`Task status: ${WORKFLOW_STATUS_CONFIG[effectiveStatus].label}`}
              className={cn(
                "control-interaction border-border-secondary text-text-tertiary hover:text-text-secondary hover:bg-control-hover active:bg-control-pressed flex shrink-0 cursor-pointer items-center gap-1 rounded-full text-[11px] font-medium transition-opacity",
                effectiveStatus === "in-progress"
                  ? "pointer-events-none ml-0 w-0 overflow-hidden border-0 px-0 py-px opacity-0 group-hover/header:pointer-events-auto group-hover/header:ml-0.5 group-hover/header:w-auto group-hover/header:border group-hover/header:px-1.5 group-hover/header:opacity-100 focus-visible:pointer-events-auto focus-visible:ml-0.5 focus-visible:w-auto focus-visible:border focus-visible:px-1.5 focus-visible:opacity-100 data-[state=open]:pointer-events-auto data-[state=open]:ml-0.5 data-[state=open]:w-auto data-[state=open]:border data-[state=open]:px-1.5 data-[state=open]:opacity-100"
                  : "ml-0.5 border px-1.5 py-px"
              )}
            >
              {effectiveStatus !== "in-progress" && (
                <WorkflowStatusIcon status={effectiveStatus} size={11} />
              )}
              <span>
                {effectiveStatus === "in-progress"
                  ? "Status"
                  : WORKFLOW_STATUS_CONFIG[effectiveStatus].label}
              </span>
              <ChevronDown className="text-text-muted h-2.5 w-2.5" />
            </button>
          </WorkspaceStatusMenu>
        )}
      </div>

      {/* Right: Run + Open buttons (desktop only) */}
      {!mobile && (
        <div className="flex shrink-0 items-center gap-2">
          {onRunTask && (
            <HeaderRunButton
              tasks={tasks ?? []}
              disabled={setupStatus === "running"}
              onRunTask={onRunTask}
              onOpenSettings={() =>
                uiActions.openEnvironmentSettings(repositoryId, locationOf({ kind }))
              }
            />
          )}
          {workspacePath && (
            <HeaderOpenButton workspaceId={workspaceId} workspacePath={workspacePath} />
          )}
          {trailingActions}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// HeaderOpenButton — split button: quick open (last-used) + dropdown
// ---------------------------------------------------------------------------

function HeaderOpenButton({
  workspaceId,
  workspacePath,
}: {
  workspaceId: string;
  workspacePath: string;
}) {
  const [apps, setApps] = useState<InstalledApp[]>([]);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);
  const { copy, copied } = useCopyToClipboard();
  const hasChat = useHasWorkspaceChat(workspaceId);
  const [lastAppId, setLastAppId] = useLastOpenInApp();
  const closeTimeoutRef = useRef<ReturnType<typeof setTimeout>>();
  const isHoveringRef = useRef(false);

  useEffect(() => {
    native.apps
      .getInstalled()
      .then(setApps)
      .catch((err) => {
        console.warn("[WorkspaceHeader] Failed to fetch installed apps:", err);
      })
      .finally(() => setLoading(false));
  }, []);

  // Default app: last-used, or first editor in the list
  const lastApp = lastAppId ? (apps.find((a) => a.id === lastAppId) ?? null) : null;
  const defaultApp = lastApp ?? apps[0] ?? null;

  function handleOpenInApp(appId: string) {
    setOpen(false);
    setLastAppId(appId);
    track("open_in_app", { app_id: appId });
    native.apps.openIn(appId, workspacePath).catch((err) => {
      console.warn("[WorkspaceHeader] Failed to open in app:", err);
    });
  }

  function handleQuickOpen() {
    if (loading) return;
    if (defaultApp) {
      handleOpenInApp(defaultApp.id);
    } else {
      setOpen(true);
    }
  }

  function handleOpen() {
    if (closeTimeoutRef.current) clearTimeout(closeTimeoutRef.current);
    isHoveringRef.current = true;
    setOpen(true);
  }

  function handleClose() {
    isHoveringRef.current = false;
    closeTimeoutRef.current = setTimeout(() => {
      if (!isHoveringRef.current) setOpen(false);
    }, 50);
  }

  useEffect(() => {
    return () => {
      if (closeTimeoutRef.current) clearTimeout(closeTimeoutRef.current);
    };
  }, []);

  // Hide only after loading confirms no apps installed (web mode)
  if (!loading && apps.length === 0) {
    return null;
  }

  const groups = groupAppsByCategory(apps);

  return (
    <DropdownMenu open={open} onOpenChange={setOpen} modal={false}>
      <div className="border-border-strong flex h-7 shrink-0 items-center rounded-lg border">
        {/* The menu closes before the clipboard answers. */}
        <span role="status" className="sr-only">
          {copied && "Copied"}
        </span>
        {/* Left: quick-open action */}
        <Tooltip delayDuration={200}>
          <TooltipTrigger asChild>
            <button
              type="button"
              onClick={handleQuickOpen}
              className="control-interaction text-text-subtle hover:bg-control-hover active:bg-control-pressed flex h-full shrink-0 items-center gap-1.5 rounded-l-lg px-2"
            >
              {defaultApp?.icon ? (
                <img
                  src={defaultApp.icon}
                  alt=""
                  className="h-4 w-4 shrink-0 rounded-xs"
                  draggable={false}
                />
              ) : (
                <ArrowUpRight className="h-[11px] w-[11px] shrink-0" />
              )}
              <span className="shrink-0 text-sm font-normal">Open</span>
            </button>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            <p className="text-xs">
              {defaultApp ? `Open in ${defaultApp.name}` : "Open in\u2026"}
              <span className="text-text-muted ml-2">⌘O</span>
            </p>
          </TooltipContent>
        </Tooltip>

        {/* Divider */}
        <div className="bg-border-strong h-4 w-px shrink-0" />

        {/* Right: dropdown chevron */}
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label="Choose app to open in"
            className="control-interaction text-text-muted hover:bg-control-hover active:bg-control-pressed hover:text-text-subtle flex h-full shrink-0 items-center rounded-r-lg px-1.5"
            onPointerEnter={handleOpen}
            onPointerLeave={handleClose}
          >
            <ChevronDown className="h-2.5 w-2.5" />
          </button>
        </DropdownMenuTrigger>
      </div>

      <DropdownMenuContent
        align="end"
        sideOffset={4}
        className="min-w-[140px] shadow-sm"
        onPointerEnter={handleOpen}
        onPointerLeave={handleClose}
      >
        {groups.map((group, groupIdx) => (
          <div key={group.category}>
            {groupIdx > 0 && <DropdownMenuSeparator />}
            {group.apps.map((app) => (
              <DropdownMenuItem
                key={app.id}
                onClick={() => handleOpenInApp(app.id)}
                className="cursor-pointer gap-2 py-1 text-xs"
              >
                {app.icon ? (
                  <img
                    src={app.icon}
                    alt=""
                    className="h-5 w-5 flex-shrink-0 rounded-xs"
                    draggable={false}
                  />
                ) : (
                  <AppIcon appId={app.id} className="h-5 w-5 flex-shrink-0" />
                )}
                <span className={lastApp?.id === app.id ? "font-medium" : ""}>{app.name}</span>
                {lastApp?.id === app.id && <Check className="text-text-muted ml-auto h-3 w-3" />}
              </DropdownMenuItem>
            ))}
          </div>
        ))}
        <DropdownMenuSeparator />
        {Object.entries({
          "Copy path": () => copy(workspacePath),
          "Copy workspace link": () => copyWorkspaceLink({ workspaceId }),
          "Copy chat link": hasChat ? () => copyWorkspaceLink(currentChatLink(workspaceId)) : null,
        }).map(([label, run]) => {
          if (!run) return null;
          const done = copied && label === "Copy path";
          return (
            <DropdownMenuItem
              key={label}
              onSelect={() => void run()}
              className="text-text-muted cursor-pointer gap-2 py-1 text-xs"
            >
              <span className="contents" aria-hidden="true">
                <CopyIcon copied={done} className="size-4" />
              </span>
              <span className="inline-grid [&>span]:[grid-area:1/1]">
                <span className={cn(done && "invisible")}>{label}</span>
                <span className={cn(!done && "invisible")}>Copied!</span>
              </span>
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
