/**
 * MessageInput — the chat composer pill.
 *
 * The chat, focus-mode overlay and activity modal share staged content and
 * explicit choices in `sessionComposerStore` by sessionId. The parent
 * supplies the model from those choices, the chat's turns and its lane's lists.
 *
 * What DOES live locally here:
 *   - @ file-picker popover open/close + query + highlighted row
 *   - / slash-command popover open/close + query + highlighted row
 *   - textarea cursor / focus / scroll (implicit in DOM)
 * These are per-interaction UI ephemera — they shouldn't cross surfaces.
 *
 * The parent submits the message. Its acknowledgement clears this input’s
 * submitted snapshot, even if more was staged in the meantime.
 */

import type { OpenChatWithModel } from "@/shared/agents/picker";
import { tempo } from "@/shared/lib/tempo";
import { ComposerTray } from "./ComposerTray";
import { useEffect, useId, useMemo } from "react";
import type { SessionStatus } from "@/shared/types";
import { agentConfigOf } from "@/features/workspace/lib/reach";
import { locationOf } from "@/features/sidebar/lib/location";
import { isMac } from "@/platform/capabilities";
import { canPlan } from "@shared/harnesses";
import { ACTIVE_TURN_STATUSES, type WorkspaceKind } from "@shared/enums";
import { useIsMobile } from "@/shared/hooks/use-mobile";
import { isCloudDirectWebMode } from "@/shared/config/webDirectMode";
import { AnimatePresence, motion } from "framer-motion";
import { Minimize2, Square, Undo2, Wrench } from "lucide-react";
import { useEditQueuedMessage } from "../api/session.queries";
import { mentionValue, useFileMention } from "../hooks/useFileMention";
import { useSession } from "../api/session.queries";
import { useArtifactTemplates } from "@/features/artifacts";
import { useCloudSlashItems } from "../hooks/useCloudSlashItems";
import { useSlashCommand } from "../hooks/useSlashCommand";
import { attachImageFiles } from "../store/sessionComposerStore";
import { useSessionComposer } from "../hooks/useSessionComposer";
import { FileMentionPopover } from "./FileMentionPopover";
import { SlashCommandPopover } from "./SlashCommandPopover";
import { setupEnvironmentPrompt } from "../lib/sessionPrompts";
import { willQueueMessage } from "../lib/queuedMessages";
import { extractImagesFromClipboard, buildMessageContent } from "../lib/imageAttachments";
import {
  ComposerInputGroup,
  ComposerSendButton,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "@/components/ui/input-group";
import { Button } from "@/components/ui/button";
import { isImeComposing } from "@/shared/lib/keyboard";
import { cn } from "@/shared/lib/utils";
import {
  classifyPastedText,
  serializePastedTextTag,
  shouldCollapsePastedText,
} from "@shared/pasted-text";
import { PastedTextCard } from "./PastedTextCard";
import { MissingAttachments } from "./MissingAttachments";
import { QueuedMessageList } from "./QueuedMessageList";
import { useComposerBots } from "@/features/bots/useComposerBots";
import { botAgentLabel } from "@shared/bots";
import { PastedImageCard } from "./PastedImageCard";
import { InspectedElementCard } from "./InspectedElementCard";
import { ArtifactCommentCard } from "./ArtifactCommentCard";
import { FileMentionCard } from "./FileMentionCard";
import { SkillMentionCard } from "./SkillMentionCard";
import { serializeInspectElement } from "../lib/parseInspectTags";
import { serializeArtifactCommentReference } from "../lib/parseArtifactCommentTags";
import { DEFAULT_THINKING_LEVEL, composerThinking, type ThinkingLevel } from "@/shared/agents";
import type { ChatModelSelection } from "@/shared/hooks/useModelLists";
import { gatewayEffort } from "@shared/gateways";
import { ModelPicker } from "./model-picker/ModelPicker";
import type { ChatSubscription } from "@/features/subscriptions/chatSubscription";
import { SubscriptionPicker } from "@/features/subscriptions/SubscriptionPicker";
import { PlanModeToggle } from "./PlanModeToggle";
import { ContextTokenIndicator } from "./ContextTokenIndicator";

interface MessageInputProps {
  /** Active session — state lives in `sessionComposerStore[sessionId]`. */
  sessionId: string;
  /** Workspace ID for @ file fuzzy-search backend. */
  workspaceId?: string | null;
  /** Workspace root path for / slash-command discovery. */
  workspacePath?: string | null;
  /** Cloud sessions hide plan mode because the sidecar runs bypass. */
  workspaceKind?: WorkspaceKind | null;
  selection: ChatModelSelection;
  /** The agent's subscriptions here and the one this chat uses; none in the cloud or on a gateway. */
  subscription?: ChatSubscription;
  switchable?: boolean;

  sending: boolean;
  sessionStatus?: SessionStatus;
  steerTurnId?: string;
  contextTokenCount?: number;
  contextUsedPercent?: number;
  /** Whether the session already has messages (gates model-switch behaviour). */
  hasMessages?: boolean;
  /** True only after a successful lookup confirms there is no project recipe. */
  environmentUnconfigured?: boolean;
  showCompactButton?: boolean;

  onSend: (content: string, mode?: "steer") => boolean | Promise<boolean>;
  /** The draft can still be edited while its workspace starts. */
  sendDisabledReason?: string;
  onCompact?: () => void;
  onStop?: () => void;
  onOpenNewTab?: OpenChatWithModel;

  /** Replaces the default "Ask a follow-up…" hint. */
  placeholder?: string;
  /** Whether `@` lists the workspace's files. Off where there is no checkout
   *  to list yet (a workspace that is still starting). */
  fileMentionsEnabled?: boolean;

  /** The level the chat starts on (its latest turn's); `defaultThinking` without one. */
  initialThinking?: ThinkingLevel;

  /** User setting — default thinking level for new sessions / clamp target
   *  when switching to a model that doesn't support the current level. */
  defaultThinking?: ThinkingLevel;

  className?: string;
}

interface ComposerStagedContentProps {
  skillMentions: ReturnType<typeof useSessionComposer>["skillMentions"];
  inspectedElements: ReturnType<typeof useSessionComposer>["inspectedElements"];
  artifactComments: ReturnType<typeof useSessionComposer>["artifactComments"];
  fileMentions: ReturnType<typeof useSessionComposer>["fileMentions"];
  imageAttachments: ReturnType<typeof useSessionComposer>["imageAttachments"];
  pastedTexts: ReturnType<typeof useSessionComposer>["pastedTexts"];
  onRemoveSkill: (id: string) => void;
  onRemoveInspectedElement: (id: string) => void;
  onRemoveArtifactComment: (id: string) => void;
  onRemoveFileMention: (id: string) => void;
  onRemoveImage: (id: string) => void;
  onRemovePastedText: (id: string) => void;
  onUpdatePastedText: (id: string, content: string) => void;
  onExpandPastedText: (id: string) => void;
}

function ComposerStagedContent({
  skillMentions,
  inspectedElements,
  artifactComments,
  fileMentions,
  imageAttachments,
  pastedTexts,
  onRemoveSkill,
  onRemoveInspectedElement,
  onRemoveArtifactComment,
  onRemoveFileMention,
  onRemoveImage,
  onRemovePastedText,
  onUpdatePastedText,
  onExpandPastedText,
}: ComposerStagedContentProps) {
  const hasPills =
    skillMentions.length > 0 ||
    inspectedElements.length > 0 ||
    artifactComments.length > 0 ||
    fileMentions.length > 0;
  const hasImages = imageAttachments.length > 0;
  const hasPastes = pastedTexts.length > 0;

  if (!hasPills && !hasImages && !hasPastes) return null;

  return (
    <div className="w-full px-3 pt-3">
      {hasPills && (
        <div className="flex flex-wrap items-start gap-2">
          <AnimatePresence initial={false}>
            {skillMentions.map((mention) => (
              <SkillMentionCard
                key={mention.id}
                mention={mention}
                onRemove={() => onRemoveSkill(mention.id)}
              />
            ))}
            {inspectedElements.map((element) => (
              <InspectedElementCard
                key={element.id}
                element={element}
                onRemove={() => onRemoveInspectedElement(element.id)}
              />
            ))}
            {artifactComments.map((comment) => (
              <ArtifactCommentCard
                key={comment.id}
                comment={comment}
                onRemove={() => onRemoveArtifactComment(comment.id)}
              />
            ))}
            {fileMentions.map((mention) => (
              <FileMentionCard
                key={mention.id}
                mention={mention}
                onRemove={() => onRemoveFileMention(mention.id)}
              />
            ))}
          </AnimatePresence>
        </div>
      )}

      {hasImages && (
        <div className={cn("flex gap-2 overflow-x-auto pt-2 pb-0.5", !hasPills && "pt-0")}>
          <AnimatePresence mode="popLayout" initial={false}>
            {imageAttachments.map((attachment) => (
              <PastedImageCard
                key={attachment.id}
                preview={attachment.preview}
                fileName={attachment.file.name}
                onRemove={() => onRemoveImage(attachment.id)}
              />
            ))}
          </AnimatePresence>
        </div>
      )}

      {hasPastes && (
        <div
          className={cn("flex flex-wrap gap-1.5 pt-2 pb-0.5", !hasPills && !hasImages && "pt-0")}
        >
          <AnimatePresence mode="popLayout" initial={false}>
            {pastedTexts.map((paste) => (
              <PastedTextCard
                key={paste.id}
                content={paste.content}
                onRemove={() => onRemovePastedText(paste.id)}
                onUpdate={(next) => onUpdatePastedText(paste.id, next)}
                onExpand={() => onExpandPastedText(paste.id)}
              />
            ))}
          </AnimatePresence>
        </div>
      )}
    </div>
  );
}

export function MessageInput({
  sessionId,
  workspaceId = null,
  workspacePath = null,
  workspaceKind = null,
  selection,
  subscription,
  switchable,
  sending,
  sessionStatus,
  steerTurnId,
  contextTokenCount = 0,
  contextUsedPercent = 0,
  hasMessages = false,
  environmentUnconfigured = false,
  showCompactButton = false,
  onSend,
  sendDisabledReason,
  onCompact,
  onStop,
  onOpenNewTab,
  initialThinking,
  defaultThinking = DEFAULT_THINKING_LEVEL,
  placeholder,
  fileMentionsEnabled = true,
  className,
}: MessageInputProps) {
  const isMobile = useIsMobile();
  const location = workspaceKind ? locationOf({ kind: workspaceKind }) : null;
  const localChat = location === "local" && sessionStatus !== undefined;
  const { switchFrom } = selection;
  const canSteer = !switchFrom && localChat && sessionStatus === "working";
  const queueing = willQueueMessage(workspaceKind, sessionStatus);
  const { edit, editing } = useEditQueuedMessage(sessionId);

  // Composer content — subscribed from the store, mutated via bound setters.
  const composer = useSessionComposer(sessionId, {
    initialModel: selection.picked,
    initialThinking,
    defaultThinking,
  });

  const {
    draft,
    beforeSwitch,
    thinkingLevel,
    planModeEnabled,
    pastedTexts,
    inspectedElements,
    artifactComments,
    fileMentions,
    skillMentions,
    imageAttachments,
  } = composer;

  const { model, agentHarness, lists: modelLists, live: listIsLive } = selection;
  const isClaudeAgent = agentHarness === "claude-code";

  const showPlanMode = canPlan(agentHarness, workspaceKind);
  const buildCombinedContent = (typed: string) => {
    const textParts: string[] = [];
    if (skillMentions.length > 0) {
      textParts.push(skillMentions.map((s) => `/${s.name}`).join(" "));
    }
    for (const el of inspectedElements) {
      textParts.push(serializeInspectElement(el));
    }
    for (const comment of artifactComments) {
      textParts.push(serializeArtifactCommentReference(comment));
    }
    if (fileMentions.length > 0) {
      textParts.push(fileMentions.map((fm) => `@${fm.path}`).join(" "));
    }
    for (const paste of pastedTexts) {
      const meta = classifyPastedText(paste.content);
      textParts.push(serializePastedTextTag({ ...meta, content: paste.content }));
    }
    if (typed) textParts.push(typed);
    const combinedText = textParts.join("\n\n");

    return buildMessageContent(combinedText, imageAttachments);
  };

  const hasContent =
    draft.trim().length > 0 ||
    pastedTexts.length > 0 ||
    imageAttachments.length > 0 ||
    inspectedElements.length > 0 ||
    artifactComments.length > 0 ||
    fileMentions.length > 0 ||
    skillMentions.length > 0;

  const disabledReason = sendDisabledReason || selection.unavailable;
  const canSend = hasContent && !sending && !editing && !disabledReason;
  const handleSend = async (mode?: "steer") => {
    if (!canSend) return;
    let typed = draft.trim();
    if (showPlanMode && /^\/plan(?:\s|$)/.test(draft)) {
      typed = typed.slice("/plan".length).trimStart();
      if (!typed) {
        composer.setDraft("");
        composer.togglePlanMode();
        return;
      }
      if (!planModeEnabled) composer.togglePlanMode();
    }
    const combined = buildCombinedContent(typed);
    if (combined && (await onSend(combined, mode))) composer.clearSent();
  };

  // @ file mention popover — local UI-ephemeral state (open/close, query,
  // selected index). Picked files get pushed into the composer store.
  const bots = useComposerBots({
    sessionId,
    local: localChat,
    chat: useSession(sessionId).data,
  });
  const { data: artifactTemplates } = useArtifactTemplates(true, !isCloudDirectWebMode());
  const mentionHint = artifactTemplates?.length ? "@ files & templates" : "@ files";
  const fileMention = useFileMention({
    bots: bots.offered,
    artifactTemplates,
    value: draft,
    workspaceId: fileMentionsEnabled ? (workspaceId ?? null) : null,
    onChange: composer.setDraft,
    onAddMention: (result) => composer.addFileMention({ path: result.path, name: result.name }),
  });

  // / slash command popover — same pattern. Picked skills → store. Rule 1: the
  // configuration where the agent runs; in the cloud, what reaches it from here.
  const agentConfig = agentConfigOf({
    kind: workspaceKind ?? "worktree",
    workspace_path: workspacePath ?? "",
    current_session_id: sessionId ?? null,
  });
  const cloudSlashItems = useCloudSlashItems(agentConfig.where === "cloud" && isClaudeAgent);
  const { togglePlanMode } = composer;
  const slashActions = useMemo(
    () =>
      showPlanMode
        ? [
            {
              kind: "action" as const,
              name: "plan",
              description: planModeEnabled ? "Exit plan mode" : "Enter plan mode",
              run: togglePlanMode,
            },
          ]
        : [],
    [showPlanMode, planModeEnabled, togglePlanMode]
  );
  const slashCommand = useSlashCommand({
    value: draft,
    config: agentConfig,
    cloudItems: cloudSlashItems,
    onChange: composer.setDraft,
    includeAgentCommands: isClaudeAgent,
    actions: slashActions,
    onAddSkill: (skill) =>
      composer.addSkillMention({ name: skill.name, description: skill.description }),
  });

  const composerId = useId();
  const showSlash =
    slashCommand.isOpen &&
    (slashCommand.loading || !!slashCommand.query || slashCommand.results.length > 0);
  const listId = showSlash
    ? `${composerId}-slash`
    : fileMention.isOpen
      ? `${composerId}-files`
      : undefined;
  const getOptionId = (value: string) => `${listId}-${encodeURIComponent(value)}`;
  const activeList = showSlash ? slashCommand : fileMention;
  const selected = showSlash
    ? slashCommand.results[slashCommand.selectedIndex]?.name
    : fileMention.selected && mentionValue(fileMention.selected);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposing(e)) return;
    // Popovers get first pass at arrow/enter/escape.
    if (listId && activeList.handleKeyDown(e)) {
      e.preventDefault();
      return;
    }
    if (e.key !== "Enter" || isMobile || e.shiftKey) return;
    const modified = e.metaKey || e.ctrlKey;
    if (modified && (!localChat || e.altKey || (isMac ? e.ctrlKey : e.metaKey))) return;
    e.preventDefault();
    void handleSend(canSteer && modified ? "steer" : undefined);
  };

  const handlePaste = async (e: React.ClipboardEvent) => {
    // Images first: preventDefault + process via store.
    const imageFiles = extractImagesFromClipboard(e);
    if (imageFiles.length > 0) {
      e.preventDefault();
      await attachImageFiles(sessionId, imageFiles);
      return;
    }
    // Long text paste (>= 15 lines or >= 1,200 chars): preventDefault + stash as a chip.
    // Short pastes fall through to native textarea handling.
    const text = e.clipboardData.getData("text/plain");
    if (!text) return;
    if (shouldCollapsePastedText(text)) {
      e.preventDefault();
      composer.addPastedText(text);
    }
  };

  const handleExpandPastedText = (id: string) => {
    const paste = pastedTexts.find((item) => item.id === id);
    if (!paste) return;
    const nextDraft = draft.trim() ? `${draft}\n\n${paste.content}` : paste.content;
    composer.setDraft(nextDraft);
    composer.removePastedText(id);
  };

  // A level the model lacks runs as the nearest it has: once the model list is
  // live, that is the one shown, and the chat keeps it, so what the picker shows
  // is what a send carries. Against the catalog alone the chat keeps its own.
  const fitTo =
    model && agentHarness && listIsLive(agentHarness) ? selection.thinkingLevels : undefined;
  const shownThinking = selection.gatewayModel
    ? (gatewayEffort(selection.gatewayThinking, thinkingLevel) ?? "off")
    : composerThinking(thinkingLevel, fitTo, defaultThinking);
  const live = !!selection.gatewayModel || fitTo !== undefined;
  const { setThinkingLevel } = composer;
  useEffect(() => {
    if (live && shownThinking !== thinkingLevel) setThinkingLevel(shownThinking);
  }, [live, shownThinking, thinkingLevel, setThinkingLevel]);

  // Suggest setup only in an empty, idle chat with a known missing recipe.
  const showSetupNudge =
    location !== null &&
    environmentUnconfigured &&
    !hasMessages &&
    !!model &&
    !sending &&
    (!sessionStatus || !ACTIVE_TURN_STATUSES.includes(sessionStatus));
  const handleSetupEnvironment = () => {
    if (location) onSend(setupEnvironmentPrompt(location));
  };

  const sendLabel = queueing ? "Queue message" : "Send message";
  let sendTitle = `${sendLabel} (Enter)`;
  if (queueing && isMobile) sendTitle = sendLabel;
  else if (canSteer) sendTitle += ` · Steer (${isMac ? "⌘" : "Ctrl+"}Enter)`;
  return (
    <div className={cn("relative z-20 shrink-0 px-2 pb-2", className)}>
      <AnimatePresence initial={false}>
        {showSetupNudge && (
          <motion.div
            key="setup-nudge"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 6, transition: tempo.moderate.exit }}
            transition={tempo.moderate}
            className="mb-2 flex"
          >
            <button
              type="button"
              onClick={handleSetupEnvironment}
              className="control-interaction text-text-muted hover:text-text-secondary border-border-subtle hover:border-border hover:bg-control-hover active:bg-control-pressed flex items-center gap-1.5 rounded-lg border border-dashed px-3 py-1.5 text-sm"
            >
              <Wrench className="h-3 w-3 shrink-0" />
              <span>Set up this project</span>
              <span aria-hidden="true" className="text-text-disabled">
                &rarr;
              </span>
            </button>
          </motion.div>
        )}
      </AnimatePresence>
      <div className="relative isolate grid grid-cols-1 [--tray-cap:min(320px,40dvh)] [&>[data-slot=input-group]]:z-10 [&>[data-slot=input-group]]:row-start-2">
        {localChat && (
          <QueuedMessageList
            leading={bots.tray}
            leadingOpen={bots.waiting}
            sessionId={sessionId}
            canSteer={canSteer}
            turnId={steerTurnId}
            editDisabled={sending || editing}
            onEdit={edit}
          />
        )}
        <AnimatePresence initial={false}>
          {listId && (
            <ComposerTray>
              {showSlash ? (
                <SlashCommandPopover
                  listId={listId}
                  getOptionId={getOptionId}
                  results={slashCommand.results}
                  loading={slashCommand.loading}
                  selectedIndex={slashCommand.selectedIndex}
                  query={slashCommand.query}
                  onHighlight={slashCommand.setSelectedIndex}
                  onSelect={slashCommand.selectItem}
                />
              ) : (
                <FileMentionPopover
                  listId={listId}
                  optionId={(option) => getOptionId(mentionValue(option))}
                  options={fileMention.options}
                  selected={fileMention.selected}
                  loading={fileMention.loading}
                  query={fileMention.query}
                  onSelect={fileMention.select}
                  modelLists={selection.lists}
                />
              )}
            </ComposerTray>
          )}
        </AnimatePresence>
        <ComposerInputGroup>
          <MissingAttachments
            pictures={composer.missingPictures}
            pastedTexts={composer.missingPastedTexts}
            onDismiss={composer.dismissMissingAttachments}
          />
          {disabledReason &&
            (sendDisabledReason ||
              modelLists.find((list) => list.harness === agentHarness)?.unanswered !==
                "pending") && (
              <p className="text-text-muted w-full px-4 pt-2 text-xs">{disabledReason}</p>
            )}
          <ComposerStagedContent
            skillMentions={skillMentions}
            inspectedElements={inspectedElements}
            artifactComments={artifactComments}
            fileMentions={fileMentions}
            imageAttachments={imageAttachments}
            pastedTexts={pastedTexts}
            onRemoveSkill={composer.removeSkillMention}
            onRemoveInspectedElement={composer.removeInspectedElement}
            onRemoveArtifactComment={composer.removeArtifactComment}
            onRemoveFileMention={composer.removeFileMention}
            onRemoveImage={composer.removeImageAttachment}
            onRemovePastedText={composer.removePastedText}
            onUpdatePastedText={composer.updatePastedText}
            onExpandPastedText={handleExpandPastedText}
          />

          <InputGroupTextarea
            aria-controls={selected === undefined ? undefined : listId}
            aria-activedescendant={
              listId && selected !== undefined ? getOptionId(selected) : undefined
            }
            value={draft}
            onChange={(e) => {
              composer.setDraft(e.target.value);
              fileMention.handleCursorChange(e);
            }}
            onPaste={handlePaste}
            // @ files and / skills read the Mac backend — web-direct has none, so
            // the hint would promise pickers that come back empty. A cloud chat's
            // `/` menu lists only what reaches a cloud turn: named when it has any.
            placeholder={
              placeholder ??
              (isCloudDirectWebMode()
                ? "Ask a follow-up…"
                : isClaudeAgent && (agentConfig.where !== "cloud" || cloudSlashItems.length > 0)
                  ? `Ask a follow-up… (${mentionHint}, / skills)`
                  : `Ask a follow-up… (${mentionHint})`)
            }
            disabled={sending}
            onKeyDown={handleKeyDown}
            onBlur={listId ? activeList.dismiss : undefined}
            onSelect={fileMention.handleCursorChange}
            onClick={fileMention.handleCursorChange}
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            className="placeholder:text-placeholder max-h-48 min-h-12 overflow-y-auto px-4 py-3"
          />

          <InputGroupAddon
            align="block-end"
            className="flex w-full flex-wrap items-center justify-between gap-x-2 gap-y-1 px-2 pt-0 pb-2"
          >
            <div className="flex min-w-0 items-center gap-0.5">
              {bots.own ? (
                // A bot's chat runs on the bot's agent and model, whoever sends.
                <span className="text-text-secondary px-2 text-sm">
                  {botAgentLabel(bots.own, modelLists)}
                </span>
              ) : (
                <ModelPicker
                  cloud={location === "cloud"}
                  model={model}
                  agentHarness={agentHarness}
                  lists={modelLists}
                  gateways={selection.gateways}
                  previousGateway={selection.previousGateway}
                  previousLabel={selection.previousLabel}
                  thinkingLevel={shownThinking}
                  preferredThinking={thinkingLevel}
                  defaultThinking={defaultThinking}
                  hasMessages={hasMessages}
                  switchable={switchable}
                  switchFrom={switchFrom}
                  onModelChange={(option, level) => {
                    if (switchable && option.agentHarness !== agentHarness)
                      composer.pickModel(
                        option.value,
                        level ?? shownThinking,
                        switchFrom ? undefined : model
                      );
                    else if (level !== undefined) composer.pickModel(option.value, level);
                    else
                      composer.setModel(
                        option.value,
                        listIsLive(option.agentHarness) ? option.thinking?.levels : undefined
                      );
                  }}
                  onThinkingLevelChange={composer.setThinkingLevel}
                  onOpenNewTab={onOpenNewTab}
                />
              )}
              {switchFrom && beforeSwitch && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-text-muted gap-1 px-2 text-xs"
                  title="Undo agent switch"
                  aria-label="Undo agent switch"
                  disabled={sending}
                  onClick={() => composer.pickModel(beforeSwitch.model, beforeSwitch.thinkingLevel)}
                >
                  <Undo2 className="size-3.5" />
                  {!isMobile && "Undo"}
                </Button>
              )}
              {subscription && !bots.own && (
                <SubscriptionPicker
                  chat={subscription}
                  model={model}
                  onPick={composer.pickSubscription}
                  onOpenNewChat={onOpenNewTab && ((id) => onOpenNewTab(model, shownThinking, id))}
                />
              )}
              {showPlanMode && planModeEnabled && (
                <PlanModeToggle onClick={composer.togglePlanMode} />
              )}
            </div>

            <div className="ml-auto flex shrink-0 items-center gap-1">
              {showCompactButton && onCompact && (
                <Button
                  onClick={onCompact}
                  disabled={sending}
                  title="Compact conversation"
                  variant="ghost"
                  size="sm"
                  className="text-warning border"
                >
                  <Minimize2 className="size-3.5" />
                  <span className="text-xs font-normal">Compact</span>
                </Button>
              )}

              <ContextTokenIndicator
                contextTokenCount={contextTokenCount}
                contextUsedPercent={contextUsedPercent}
                onCompact={onCompact}
              />

              {sessionStatus && ACTIVE_TURN_STATUSES.includes(sessionStatus) && (
                <InputGroupButton
                  onClick={onStop}
                  variant="default"
                  size="icon-sm"
                  title="Stop execution"
                  aria-label="Stop execution"
                  className="rounded-full"
                >
                  <Square className="h-3.5 w-3.5 fill-current" />
                </InputGroupButton>
              )}

              <ComposerSendButton
                onClick={() => void handleSend()}
                disabled={!canSend}
                hasContent={hasContent}
                title={disabledReason ?? sendTitle}
                aria-label={sendLabel}
              />
            </div>
          </InputGroupAddon>
        </ComposerInputGroup>
      </div>
    </div>
  );
}
