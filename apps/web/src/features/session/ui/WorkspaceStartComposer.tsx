/** This workspace has no chat yet. Its draft moves to the first chat when it opens. */
import { canPlan } from "@shared/harnesses";
import type { Workspace } from "@/shared/types";
import { useStore } from "zustand";
import { useChatRoute } from "@/features/subscriptions/useChatRoute";
import { useDefaultThinkingLevel } from "@/features/settings/api";
import { FIRST_MESSAGE_PLACEHOLDER } from "@/features/workspace/lib/newWorkspace";
import {
  pendingFirstMessages,
  useWorkspaceStartStore,
} from "@/features/workspace/store/workspaceStartStore";
import { composerStore } from "../store/sessionComposerStore";
import { ImageDropTarget } from "./ImageDropTarget";
import { MessageInput } from "./MessageInput";

export function WorkspaceStartComposer({ workspace }: { workspace: Workspace }) {
  const pending = useWorkspaceStartStore((state) => state.pending[workspace.id]);
  const defaultThinking = useDefaultThinkingLevel();
  const picked = useStore(composerStore(), (s) => s.composers[workspace.id]?.model);
  const pickedSubscription = useStore(
    composerStore(),
    (s) => s.composers[workspace.id]?.subscriptionId
  );
  const { selection, subscription } = useChatRoute({
    workspaceId: workspace.id,
    cloud: workspace.kind === "cloud",
    picked: picked ?? pending?.model,
    pickedSubscription: pickedSubscription ?? pending?.subscriptionId,
  });

  const handleSend = (message: string) => {
    const composer = composerStore().getState().composers[workspace.id];
    if (
      !composer ||
      !selection.model ||
      selection.unavailable ||
      pendingFirstMessages.get(workspace.id)
    )
      return false;
    pendingFirstMessages.set(workspace.id, {
      message,
      model: selection.model,
      thinkingLevel: composer.thinkingLevel,
      subscriptionId: subscription?.current?.id,
      planMode: composer.planModeEnabled && canPlan(selection.agentHarness, workspace.kind),
    });
    return true;
  };

  return (
    <ImageDropTarget composerId={workspace.id}>
      <MessageInput
        sessionId={workspace.id}
        workspaceId={workspace.id}
        // No checkout yet: no files to list, and only the skills every project has.
        fileMentionsEnabled={false}
        workspacePath={null}
        workspaceKind={workspace.kind}
        // It opens with what the waiting message was sent with.
        selection={selection}
        subscription={subscription}
        defaultThinking={pending?.thinkingLevel ?? defaultThinking}
        sending={false}
        // While a message waits, the agent the chat will have is decided.
        hasMessages={!!pending}
        environmentUnconfigured={false}
        placeholder={pending ? "Draft a follow-up…" : FIRST_MESSAGE_PLACEHOLDER}
        sendDisabledReason={pending ? "You can send this draft when the chat opens." : undefined}
        onSend={handleSend}
      />
    </ImageDropTarget>
  );
}
