import { Collapse } from "@/components/ui/collapse";
import { useState, useCallback, useRef, useMemo, useLayoutEffect } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "@/shared/api/queryKeys";
import {
  ArrowUp,
  ChevronDown,
  ChevronRight,
  FolderGit2,
  FolderOpen,
  GitBranch,
  Monitor,
} from "lucide-react";
import { capabilities } from "@/platform/capabilities";
import { isCloudDirectWebMode } from "@/shared/config/webDirectMode";
import { useRemoteMachines, type RemoteMachineWithStatus } from "@/shared/hooks/useRemoteMachines";
import { navigateWebPath } from "@/shared/lib/appHistory";
import { formatTimeAgo } from "@/shared/lib/formatters";
import { machineLastSeenIso, partitionRemoteMachines } from "@/shared/lib/remoteMachines";
import { cn } from "@/shared/lib/utils";
import { THIS_COMPUTER } from "@/features/sidebar/lib/location";
import { useSidebarStore } from "@/features/sidebar/store/sidebarStore";
import { useHomeComposer } from "@/features/session/hooks/useSessionComposer";
import { useExperimentalFeature } from "@/shared/hooks/useExperimentalFeature";
import {
  extractImagesFromClipboard,
  buildMessageContent,
} from "@/features/session/lib/imageAttachments";
import { attachImageFiles, HOME_COMPOSER_ID } from "@/features/session/store/sessionComposerStore";
import { returnContentToComposer } from "@/features/session/lib/returnToComposer";
import { ImageDropTarget } from "@/features/session/ui/ImageDropTarget";
import { MissingAttachments } from "@/features/session/ui/MissingAttachments";
import { PastedImageCard } from "@/features/session/ui/PastedImageCard";
import type { Repository } from "../types";
import { tempo } from "@/shared/lib/tempo";
import { CloudToggle, BranchPickerButton } from "./composer/ComposerControls";
import { CoordinatorToggle, coordinatorDescription } from "./composer/CoordinatorToggle";
import { RepoPicker } from "./composer/RepoPicker";
import { useNewChatSelection } from "./composer/useNewChatSelection";
import { useComposerLocation } from "./composer/useComposerLocation";
import { ModelPicker } from "@/features/session/ui/model-picker/ModelPicker";
import type { ThinkingLevel } from "@/shared/agents";
import { uiActions, useUIStore } from "@/shared/stores/uiStore";
import { FIRST_MESSAGE_PLACEHOLDER } from "@/features/workspace/lib/newWorkspace";
import { GitHubIcon } from "@/shared/components/icons/GitHubIcon";
import { addProjectActions, composerProjects, type AddProjectAction } from "../lib/addProject";
import { cloudOnlyReason, cloudOnlySendBlock } from "../lib/cloudControl";
import { useRepoBranches } from "@/features/workspace/api";
import { toast } from "sonner";

const HOME_PANE =
  "flex h-full min-h-0 flex-1 flex-col items-center overflow-y-auto [container-type:size]";
// 112px is half the measured 223.6px empty heading-and-composer block.
// A fixed offset keeps the heading in place as the composer grows.
const HOME_HEADING =
  "enter-step text-text-primary mt-[max(24px,calc(45cqh-112px))] w-full max-w-[720px] px-4 text-center text-2xl font-medium tracking-tight [--enter-y:8px] sm:px-6";

// ── Persistence ─────────────────────────────────────────────────────
const LAST_REPO_KEY = "deus:welcome-last-repo";

function getStoredRepoId(): string | null {
  try {
    return localStorage.getItem(LAST_REPO_KEY);
  } catch {
    return null;
  }
}

function setStoredRepoId(id: string) {
  try {
    localStorage.setItem(LAST_REPO_KEY, id);
  } catch {
    /* localStorage unavailable */
  }
}

// ── Quick Prompts ───────────────────────────────────────────────────
const QUICK_PROMPTS = [
  "Find and fix bugs",
  "Write missing tests",
  "Explain this codebase",
  "Clean up the code",
  "Update dependencies",
];

// ── Types ───────────────────────────────────────────────────────────
interface HomeViewProps {
  repos: Repository[];
  hasWorkspaces: boolean;
  /** Web-direct discovery state: loading and a failed load are not an empty account. */
  repoGroupsLoading?: boolean;
  repoGroupsError?: string | null;
  onSendMessage: (
    repoId: string,
    message: string,
    model: string,
    branch?: string,
    location?: "local" | "cloud",
    /** The thinking level picked here; absent for a model with no thinking control. */
    thinkingLevel?: ThinkingLevel,
    /** In the cloud, the organization it starts in (the composer's). */
    organizationId?: string | null,
    role?: "coordinator"
  ) => Promise<boolean>;
  onOpenProject?: () => void;
  onCloneRepository?: () => void;
  onStartNewProject?: () => void;
  /**
   * The cloud's add dialog, for an organization (the composer's, from its
   * project picker); the window's when none is given.
   */
  onAddFromGitHub?: (organizationId?: string | null) => void;
  /** The ways to add a project by the window's place (the zero state and the footer). */
  addActions?: AddProjectAction[];
}

/**
 * HomeView — "Gravity Well" input-first workspace launcher.
 *
 * Design direction: The message input is the gravitational center.
 * Repo picker and model selector live in a context bar at the top
 * of the input card. Quick prompts orbit below. The question headline
 * draws the eye downward into the input.
 *
 * Flow: user types message + picks repo/model -> onSendMessage()
 * -> parent creates workspace + session, transitions to two-panel layout.
 */
export function HomeView({
  repos = [],
  hasWorkspaces,
  repoGroupsLoading = false,
  repoGroupsError = null,
  onSendMessage,
  onOpenProject,
  onCloneRepository,
  onStartNewProject,
  onAddFromGitHub,
  addActions: windowAddActions,
}: HomeViewProps) {
  const hasRepos = repos.length > 0;

  // What sent the user here may name a project to start in and a draft to
  // start from (a project's "+", a starter prompt, a message handed back).
  const request = useUIStore((s) => s.newWorkspaceRequest);

  // ── Input state ─────────────────────────────────────────────────
  const {
    draft: message,
    setDraft: setMessage,
    imageAttachments: attachments,
    removeImageAttachment: removeAttachment,
    missingPictures,
    missingPastedTexts,
    dismissMissingAttachments,
    clearSent,
  } = useHomeComposer();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const coordinatorWorkspaces = useExperimentalFeature("coordinator_workspaces");
  const [coordinatorSelected, setCoordinatorSelected] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const handlePaste = async (e: React.ClipboardEvent) => {
    const files = extractImagesFromClipboard(e);
    if (!files.length) return;
    e.preventDefault();
    await attachImageFiles(HOME_COMPOSER_ID, files);
  };

  // ── Repo selection ──────────────────────────────────────────────
  // User-chosen repo ID — null means "use derived default"
  // Only a deliberate choice (picked, or named by what sent the user here);
  // the last project used is the derived default, if it can run where the
  // composer points.
  const [userRepoId, setUserRepoId] = useState<string | null>(
    // Not checked against `repos`: a project added a moment ago is not listed yet.
    () => request?.repoId ?? null
  );

  if (request?.repoId && request.repoId !== userRepoId) setUserRepoId(request.repoId);
  useLayoutEffect(() => {
    if (!request || useUIStore.getState().newWorkspaceRequest !== request) return;
    if (request.draft !== undefined) setMessage(request.draft);
    if (request.returnedMessage !== undefined)
      void returnContentToComposer(HOME_COMPOSER_ID, request.returnedMessage);
    if (request.repoId) setStoredRepoId(request.repoId);
    // Not cancelled on cleanup: clearing the request runs this effect again.
    setTimeout(() => textareaRef.current?.focus(), 50);
    uiActions.clearNewWorkspaceRequest();
  }, [request, setMessage]);

  // Where the new workspace runs: local worktree (default) or agnt cloud
  // sandbox. Starts from the window's place (cloud only when ready there) and
  // follows it.
  const composerPlace = useComposerLocation();
  const { setLocation } = composerPlace;

  // The projects the composer offers follow where it points (the sidebar's
  // rule), and so does its preselection: user pick > stored > first that runs.
  const [shownRepoId, setShownRepoId] = useState<string | null>(null);
  const { listed: pickerRepos, selectedId: selectedRepoId } = useMemo(
    () =>
      composerProjects(repos, composerPlace.location, {
        chosen: userRepoId,
        shown: shownRepoId,
        stored: getStoredRepoId(),
      }),
    [repos, composerPlace.location, userRepoId, shownRepoId]
  );
  if (selectedRepoId !== shownRepoId) setShownRepoId(selectedRepoId);

  const selectedRepo = useMemo(
    () => repos.find((r) => r.id === selectedRepoId) ?? null,
    [repos, selectedRepoId]
  );

  // ── Branch selection ──────────────────────────────────────────────
  // A project with no folder on this computer runs only in the cloud: the
  // switch is on and cannot be turned off, whatever the composer's own choice.
  const lockedReason = cloudOnlyReason(selectedRepo);
  const location = lockedReason ? "cloud" : composerPlace.location;
  const coordinator = coordinatorWorkspaces && location === "local" && coordinatorSelected;
  const cloudOrganizationId =
    location === "cloud" ? (composerPlace.organization?.id ?? null) : null;
  const ignoreLocation = useCallback(() => {}, []);
  // The model and thinking level the new chat runs on.
  const selection = useNewChatSelection(location);

  // Adding a project follows the place: the picker the composer's, the rest the window's.
  const folderPicker = { nativeFolderPicker: capabilities.nativeFolderPicker };
  const pickerActions = addProjectActions(location, folderPicker);
  const windowActions = windowAddActions ?? addProjectActions("local", folderPicker);
  const addCards: Record<
    AddProjectAction,
    { icon: typeof FolderOpen; title: string; hint: string; link: string; run?: () => void }
  > = {
    "start-new": {
      icon: FolderGit2,
      title: "Start a new project",
      hint: "Create a project from scratch or a template",
      link: "Start new project",
      run: onStartNewProject,
    },
    clone: {
      icon: GitBranch,
      title: "Clone from GitHub",
      hint: "Paste a repository URL or search your GitHub repos",
      link: "Clone from GitHub",
      run: onCloneRepository,
    },
    "open-local": {
      icon: FolderOpen,
      title: "Open a local project",
      hint: "Browse your filesystem for an existing codebase",
      link: "Open local project",
      run: onOpenProject,
    },
    "add-from-github": {
      icon: GitHubIcon as typeof FolderOpen,
      title: "Add from GitHub",
      hint: "A repository to work on in the cloud, without cloning it here",
      link: "Add from GitHub",
      run: () => onAddFromGitHub?.(),
    },
  };
  const [branchSelection, setBranchSelection] = useState<{ repoId: string; branch: string } | null>(
    null
  );
  const selectedBranch = branchSelection?.repoId === selectedRepoId ? branchSelection.branch : null;
  // A project with no folder here: GitHub names its default branch (listed first).
  const githubBranches = useRepoBranches(lockedReason ? selectedRepoId : null, cloudOrganizationId);
  const defaultBranch =
    (lockedReason ? githubBranches.data?.branches[0]?.name : undefined) ??
    selectedRepo?.git_default_branch ??
    "main";
  const displayBranch = selectedBranch ?? defaultBranch;

  const handleSelectRepo = useCallback((repoId: string) => {
    setUserRepoId(repoId);
    setStoredRepoId(repoId);
    setTimeout(() => textareaRef.current?.focus(), 50);
  }, []);

  // ── Send ────────────────────────────────────────────────────────
  const hasContent = message.trim().length > 0 || attachments.length > 0;
  const canSend =
    hasContent && !!selectedRepoId && !!selection.model && !selection.unavailable && !isSubmitting;

  // A project that runs only in the cloud, where the cloud cannot be used now.
  const sendBlock = cloudOnlySendBlock({
    repo: selectedRepo,
    cloudReady: composerPlace.cloudReady,
    organizationName: composerPlace.organization?.name ?? null,
  });

  const handleSend = useCallback(async () => {
    if (!canSend || !selectedRepoId || !selection.model) return;
    if (sendBlock) {
      toast.error(sendBlock);
      return;
    }
    const content = buildMessageContent(message.trim(), attachments);
    if (!content) return;
    setIsSubmitting(true);
    try {
      // The message stays in the composer until its workspace exists: one that
      // could not be created (the reason is toasted) is still here to send again.
      const started = await onSendMessage(
        selectedRepoId,
        content,
        selection.model,
        selectedBranch ?? undefined,
        location,
        selection.sentThinkingLevel,
        cloudOrganizationId,
        ...(coordinator ? ["coordinator" as const] : [])
      );
      if (!started) return;
      clearSent();
    } finally {
      setIsSubmitting(false);
    }
  }, [
    canSend,
    selectedRepoId,
    sendBlock,
    message,
    attachments,
    selection.model,
    selection.sentThinkingLevel,
    selectedBranch,
    location,
    cloudOrganizationId,
    coordinator,
    onSendMessage,
    clearSent,
  ]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (
        e.key === "Enter" &&
        !e.shiftKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.nativeEvent.isComposing
      ) {
        e.preventDefault();
        handleSend();
      }
    },
    [handleSend]
  );

  // Quick prompts fill the textarea — user can review/edit before sending.
  // This avoids accidental sends and lets users customize the prompt.
  const handleQuickPrompt = useCallback(
    (prompt: string) => {
      if (!selectedRepoId || isSubmitting) return;
      setMessage(prompt);
      // Focus + move cursor to end so user can append or edit
      setTimeout(() => {
        const ta = textareaRef.current;
        if (ta) {
          ta.focus();
          ta.style.height = "auto";
          ta.style.height = `${Math.min(ta.scrollHeight, 192)}px`;
        }
      }, 10);
    },
    [selectedRepoId, isSubmitting, setMessage]
  );

  // Auto-resize textarea
  const handleTextareaChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      setMessage(e.target.value);
      const ta = e.target;
      ta.style.height = "auto";
      ta.style.height = `${Math.min(ta.scrollHeight, 192)}px`;
    },
    [setMessage]
  );

  if (isCloudDirectWebMode()) {
    return (
      <CloudSessionsHome
        hasSessions={hasWorkspaces}
        loading={repoGroupsLoading}
        error={repoGroupsError}
      />
    );
  }

  return (
    <div className={HOME_PANE}>
      <h1 key={hasRepos ? "has-repos" : "zero-repos"} className={cn(HOME_HEADING, "mb-6")}>
        {hasRepos ? "What are we building?" : "Start with a project"}
      </h1>

      {/* Input Card — the gravitational center */}
      <div className="enter-step w-full max-w-[720px] px-4 [--enter-y:12px] [--step:1] sm:px-6">
        <ImageDropTarget
          composerId={HOME_COMPOSER_ID}
          disabled={!hasRepos || isSubmitting}
          className="bg-bg-raised dark:bg-bg-surface overflow-visible rounded-2xl p-1 transition-shadow"
        >
          {/* Context bar — repo + branch grouped left, cloud toggle right */}
          <div className="flex items-center justify-between px-1 py-0.5">
            <div className="flex min-w-0 items-center">
              {/* Repo picker trigger */}
              {hasRepos ? (
                <RepoPicker
                  repos={pickerRepos}
                  selectedRepo={selectedRepo}
                  onSelect={handleSelectRepo}
                  addActions={pickerActions}
                  onOpenProject={onOpenProject}
                  onCloneRepository={onCloneRepository}
                  onStartNewProject={onStartNewProject}
                  onAddFromGitHub={() => onAddFromGitHub?.(composerPlace.organization?.id ?? null)}
                />
              ) : (
                /* Zero repos — "Add a project" label */
                <span className="text-text-muted flex items-center gap-1.5 px-2.5 py-1.5 text-xs">
                  <FolderOpen className="size-3" />
                  <span className="font-medium">Add a project</span>
                </span>
              )}

              {/* Branch picker — beside the repo it belongs to */}
              {hasRepos && selectedRepoId && (
                <BranchPickerButton
                  repoId={selectedRepoId}
                  organizationId={cloudOrganizationId}
                  displayBranch={displayBranch}
                  onBranchSelect={(name) => {
                    if (name === defaultBranch) {
                      setBranchSelection(null);
                    } else if (selectedRepoId) {
                      setBranchSelection({ repoId: selectedRepoId, branch: name });
                    }
                  }}
                />
              )}
            </div>

            {/* Cloud toggle (right) — off by default; on = agnt sandbox */}
            {hasRepos && (
              <CloudToggle
                location={location}
                onLocationChange={lockedReason ? ignoreLocation : setLocation}
                lockedReason={lockedReason}
                repoId={selectedRepoId || null}
                organization={composerPlace.organization}
                organizations={composerPlace.organizations}
                onOrganizationChange={composerPlace.setOrganization}
                cloudReady={composerPlace.cloudReady}
                withTooltip
              />
            )}
          </div>

          {/* Inner card — typing surface (textarea + bottom toolbar) */}
          <div className="bg-bg-elevated relative overflow-visible rounded-xl transition-shadow focus-within:shadow-sm">
            <MissingAttachments
              pictures={missingPictures}
              pastedTexts={missingPastedTexts}
              onDismiss={dismissMissingAttachments}
            />
            {/* Image previews — shown above textarea when images are pasted/dropped */}
            <AnimatePresence>
              {attachments.length > 0 && (
                <Collapse className="flex gap-2 overflow-x-auto px-3 pt-3">
                  <AnimatePresence mode="popLayout">
                    {attachments.map((attachment) => (
                      <PastedImageCard
                        key={attachment.id}
                        preview={attachment.preview}
                        fileName={attachment.file.name}
                        onRemove={() => removeAttachment(attachment.id)}
                        size="sm"
                      />
                    ))}
                  </AnimatePresence>
                </Collapse>
              )}
            </AnimatePresence>

            {/* Textarea — the hero input */}
            <textarea
              ref={textareaRef}
              value={message}
              onChange={handleTextareaChange}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
              placeholder={hasRepos ? FIRST_MESSAGE_PLACEHOLDER : "Add a project to get started"}
              disabled={!hasRepos || isSubmitting}
              aria-label="Message to start a new workspace"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              rows={3}
              className={cn(
                "text-text-primary placeholder:text-text-disabled w-full resize-none bg-transparent px-4 pt-3 pb-1 text-sm leading-relaxed outline-none",
                "max-h-48 min-h-[76px] overflow-y-auto",
                !hasRepos && "pointer-events-none opacity-40"
              )}
            />

            {/* Bottom toolbar — model picker (left) + send button (right) */}
            <div className="flex items-center justify-between px-1.5 pt-0.5 pb-2">
              <div className="flex min-w-0 items-center">
                <ModelPicker
                  cloud={location === "cloud"}
                  model={selection.model}
                  agentHarness={selection.agentHarness}
                  lists={selection.lists}
                  gateways={selection.gateways}
                  thinkingLevel={selection.thinkingLevel}
                  preferredThinking={selection.preferredThinking}
                  defaultThinking={selection.defaultThinking}
                  hasMessages={false}
                  onModelChange={selection.setModel}
                  onThinkingLevelChange={selection.setThinkingLevel}
                  side="bottom"
                />

                {hasRepos && coordinatorWorkspaces && (
                  <CoordinatorToggle
                    cloud={location === "cloud"}
                    enabled={coordinator}
                    onToggle={() => setCoordinatorSelected((on) => !on)}
                  />
                )}
              </div>

              {/* Send button */}
              <button
                type="button"
                onClick={handleSend}
                disabled={!canSend}
                aria-label="Send message"
                title={selection.unavailable ?? "Send message (Enter)"}
                className={cn(
                  "control-interaction mr-1 flex h-7 w-7 items-center justify-center rounded-full",
                  canSend
                    ? "bg-button-primary text-button-primary-foreground hover:opacity-90"
                    : "bg-bg-muted text-text-disabled cursor-default"
                )}
              >
                {isSubmitting ? (
                  <div className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
                ) : (
                  <ArrowUp className="h-3.5 w-3.5" />
                )}
              </button>
            </div>
          </div>
        </ImageDropTarget>
        <AnimatePresence initial={false}>
          {hasRepos && coordinator && (
            <Collapse key="coordinator">
              <p className="text-text-muted px-2 pt-2 text-sm">{coordinatorDescription}</p>
            </Collapse>
          )}
        </AnimatePresence>
      </div>

      <AnimatePresence>
        {hasRepos && !message.trim() && !hasWorkspaces && (
          <motion.div
            key="quick-prompts"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 4, transition: tempo.moderate.exit }}
            transition={{ ...tempo.moderate, delay: 2 * tempo.step }}
            className="mt-3 flex w-full max-w-[720px] flex-wrap gap-2 px-4 sm:px-6"
          >
            {QUICK_PROMPTS.map((prompt, i) => (
              <button
                key={prompt}
                type="button"
                style={{ "--step": 2 + i } as React.CSSProperties}
                onClick={() => handleQuickPrompt(prompt)}
                disabled={!selectedRepoId || isSubmitting}
                className={cn(
                  "enter-step [--enter-time:var(--tempo-moderate)] [--enter-y:4px]",
                  "bg-bg-raised dark:bg-bg-surface text-text-muted rounded-lg px-3 py-2 text-xs transition-colors",
                  "hover:bg-bg-muted dark:hover:bg-bg-elevated hover:text-text-secondary",
                  "disabled:pointer-events-none disabled:opacity-40"
                )}
              >
                {prompt}
              </button>
            ))}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Zero-repo state — project action cards replace quick prompts */}
      <AnimatePresence>
        {!hasRepos && (
          <motion.div
            key="zero-state"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 12, transition: tempo.slow.exit }}
            transition={{ ...tempo.slow, delay: 3 * tempo.step }}
            className="mt-6 w-full max-w-[560px] px-4 pb-6 sm:px-6"
          >
            <p className="text-text-muted mb-4 text-sm">
              Add a project to start working with your AI coding agent.
            </p>

            <div className="border-border-subtle bg-bg-elevated/60 overflow-hidden rounded-xl border">
              {windowActions.map((action, index) => {
                const card = addCards[action];
                const Icon = card.icon;
                return (
                  <div key={action}>
                    {index > 0 && <div className="border-border-subtle/50 mx-4 border-t" />}
                    <button
                      type="button"
                      onClick={card.run}
                      className="hover:bg-bg-raised/40 flex w-full items-start gap-3.5 px-4 py-3.5 text-left transition-colors"
                    >
                      <div className="bg-bg-muted mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg">
                        <Icon className="text-text-tertiary h-4 w-4" />
                      </div>
                      <div>
                        <h3 className="text-text-primary text-sm font-medium">{card.title}</h3>
                        <p className="text-text-muted mt-0.5 text-xs">{card.hint}</p>
                      </div>
                    </button>
                  </div>
                );
              })}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {hasRepos && (
          <motion.div
            key="footer"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0, transition: tempo.slow.exit }}
            transition={{ ...tempo.slow, delay: 4 * tempo.step }}
            className="mt-auto flex items-center justify-center gap-3 py-6"
          >
            {windowActions.map((action, index) => (
              <span key={action} className="flex items-center gap-3">
                {index > 0 && (
                  <span className="bg-foreground/10 inline-block h-1 w-1 rounded-full" />
                )}
                <button
                  type="button"
                  onClick={addCards[action].run}
                  className="text-text-disabled hover:text-text-muted text-xs underline-offset-4 transition-colors hover:underline"
                >
                  {addCards[action].link}
                </button>
              </span>
            ))}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

// ── Web-direct home ─────────────────────────────────────────────────
const DESKTOP_DOWNLOAD_URL = "https://github.com/zvadaadam/deus-machine/releases";

const CLOUD_HOME_COPY = {
  loading: ["Loading your cloud sessions…", "Fetching them from Deus Cloud."],
  error: ["Couldn't load your cloud sessions", "Discovery failed."],
  sessions: [
    "Your cloud sessions",
    "Open one from the sidebar, which refreshes every minute and when you return to this tab. Start a session in the Deus desktop app.",
  ],
  empty: [
    "No cloud sessions yet",
    "Start a session in the Deus desktop app, then open it from the sidebar in any browser.",
  ],
} as const;

export function HomeComputersSection({
  machines,
}: {
  machines: readonly RemoteMachineWithStatus[];
}) {
  const [offlineExpanded, setOfflineExpanded] = useState(false);
  const { inline, collapsedOffline } = useMemo(() => partitionRemoteMachines(machines), [machines]);

  if (machines.length === 0) return null;

  function openComputer(machineId: string) {
    useSidebarStore.getState().setPlace(THIS_COMPUTER);
    navigateWebPath(`/s/${encodeURIComponent(machineId)}`);
  }

  return (
    <div className="enter-step mb-6 w-full max-w-[460px] px-4 [--enter-y:8px] [--step:2] sm:px-6">
      <p className="text-text-muted mb-2.5 text-left text-xs font-medium tracking-wide uppercase">
        Your computers
      </p>
      {inline.length > 0 && (
        <div className="border-border-subtle bg-bg-elevated/60 divide-border-subtle/60 divide-y overflow-hidden rounded-xl border">
          {inline.map((machine) => (
            <HomeComputerCardRow
              key={machine.id}
              machine={machine}
              onSelect={() => openComputer(machine.id)}
            />
          ))}
        </div>
      )}
      {collapsedOffline.length > 0 && (
        <div className={cn(inline.length > 0 && "mt-2.5")}>
          <button
            type="button"
            data-slot="home-offline-computers-toggle"
            aria-expanded={offlineExpanded}
            onClick={() => setOfflineExpanded((prev) => !prev)}
            className="text-text-muted hover:text-text-secondary flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-xs transition-colors"
          >
            <span>Offline computers ({collapsedOffline.length})</span>
            <span className="inline-flex items-center gap-1">
              <span>{offlineExpanded ? "Hide" : "Show"}</span>
              {offlineExpanded ? (
                <ChevronDown className="size-3.5" />
              ) : (
                <ChevronRight className="size-3.5" />
              )}
            </span>
          </button>
          {offlineExpanded && (
            <>
              <div className="border-border-subtle/80 bg-bg-elevated/40 divide-border-subtle/50 mt-1.5 divide-y overflow-hidden rounded-xl border">
                {collapsedOffline.map((machine) => (
                  <HomeComputerCardRow
                    key={machine.id}
                    machine={machine}
                    onSelect={() => openComputer(machine.id)}
                  />
                ))}
              </div>
              <div className="mt-2 flex justify-end px-1">
                <button
                  type="button"
                  data-slot="home-manage-computers"
                  onClick={() => navigateWebPath("/connect")}
                  className="text-text-muted hover:text-text-primary text-xs underline-offset-4 transition-colors hover:underline"
                >
                  Manage computers
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function HomeComputerCardRow({
  machine,
  onSelect,
}: {
  machine: RemoteMachineWithStatus;
  onSelect: () => void;
}) {
  const lastSeen = machineLastSeenIso(machine);
  const subtitle =
    machine.online === true
      ? "Online"
      : machine.online === false
        ? lastSeen
          ? `Offline · Last seen ${formatTimeAgo(lastSeen)}`
          : "Offline"
        : lastSeen
          ? `Last seen ${formatTimeAgo(lastSeen)}`
          : "Ready to connect";

  return (
    <button
      type="button"
      onClick={onSelect}
      className="hover:bg-bg-raised/60 flex w-full items-center gap-3 px-4 py-3 text-left transition-colors"
    >
      <span className="bg-bg-muted relative flex size-8 shrink-0 items-center justify-center rounded-lg">
        <Monitor className="text-text-secondary size-4" />
        {machine.online !== null && (
          <span
            data-slot="home-machine-dot"
            data-online={machine.online ? "true" : "false"}
            className={cn(
              "ring-bg-elevated absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2",
              machine.online ? "bg-success" : "bg-text-muted/40"
            )}
          />
        )}
      </span>
      <span className="min-w-0 flex-1">
        <span className="text-text-primary block truncate text-sm font-medium">
          Connect to {machine.name}
        </span>
        <span className="text-text-muted block text-xs">{subtitle}</span>
      </span>
      <ChevronRight className="text-text-muted size-4 shrink-0" />
    </button>
  );
}

function CloudSessionsHome({
  hasSessions,
  loading,
  error,
}: {
  hasSessions: boolean;
  /** Discovery in flight. */
  loading: boolean;
  /** Discovery failed (the message). */
  error: string | null;
}) {
  const queryClient = useQueryClient();
  const { machines } = useRemoteMachines();
  const hasMachines = machines.length > 0;
  // A background refresh can fail while the sidebar still has sessions.
  const state = loading ? "loading" : hasSessions ? "sessions" : error ? "error" : "empty";
  const [defaultTitle, defaultSubtitle] = CLOUD_HOME_COPY[state];
  const title = state === "empty" && hasMachines ? "Your computers & cloud" : defaultTitle;
  const subtitle =
    state === "empty" && hasMachines
      ? "Connect directly to a computer running Deus, or start a cloud session from desktop."
      : defaultSubtitle;

  return (
    <div className={HOME_PANE}>
      <h1 key={state} className={cn(HOME_HEADING, "mb-2")}>
        {title}
      </h1>
      <p className="enter-step text-text-muted mb-6 w-full max-w-[560px] px-4 text-center text-sm [--enter-y:8px] [--step:1] sm:px-6">
        {state === "error" && error ? error : subtitle}
      </p>

      <HomeComputersSection machines={machines} />

      {state === "error" && (
        <button
          type="button"
          onClick={() => void queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.all })}
          className="enter-step control-interaction bg-button-primary text-button-primary-foreground hover:bg-button-primary/90 active:bg-button-primary/80 rounded-lg px-4 py-2 text-sm font-normal [--enter-time:var(--tempo-moderate)] [--enter-y:8px] [--step:2]"
        >
          Try again
        </button>
      )}
      {state === "empty" && !hasMachines && (
        <div className="enter-step flex flex-wrap items-center justify-center gap-3 [--enter-time:var(--tempo-moderate)] [--enter-y:8px] [--step:2]">
          <a
            href={DESKTOP_DOWNLOAD_URL}
            target="_blank"
            rel="noreferrer"
            className="control-interaction bg-button-primary text-button-primary-foreground hover:bg-button-primary/90 active:bg-button-primary/80 rounded-lg px-4 py-2 text-sm font-normal"
          >
            Download Deus for macOS
          </a>
        </div>
      )}
    </div>
  );
}
