import { useBoardWorkspace } from "./workspaces";
import { useUnreadStore } from "@/features/session/store/unreadStore";
import { workspaceRowStatus } from "@/features/sidebar/lib/status";
import {
  gitLifecycleLabel,
  WorkspaceGitIcon,
  WorkspaceAttention,
} from "@/features/sidebar/ui/WorkspaceGitIcon";
import { GitBranch } from "lucide-react";
import { LabelPill } from "@/components/ui/label-pill";
import { linkToWorkspace } from "@/features/workspace/lib/workspaceAddress";
import { showWorkspace } from "@/features/workspace/lib/openWorkspace";
import type { Workspace } from "@/features/workspace/types";
import { onPlainClick } from "./chatLink";

/** How a workspace stands, as the sidebar marks it. One that is archived has only a branch. */
export function useWorkspaceMark(workspace: Workspace | undefined) {
  const unread = useUnreadStore((s) => s.unreadSessionIds);
  if (!workspace) return { icon: <GitBranch aria-hidden />, label: undefined };
  const { status, working, attention, description } = workspaceRowStatus(workspace, unread);
  const git = !working && gitLifecycleLabel(workspace);
  const words = git ? (description === "idle" ? git : `${description}, ${git}`) : description;
  const label = words.charAt(0).toUpperCase() + words.slice(1);
  const icon = (
    <span aria-hidden className="relative inline-flex h-4 w-4 shrink-0 items-center justify-center">
      <WorkspaceGitIcon workspace={workspace} displayStatus={status} working={working} size={12} />
      {attention && (
        <span className="absolute top-0 right-0 flex">
          <WorkspaceAttention status={status} attention={attention} size="sm" />
        </span>
      )}
    </span>
  );
  return { icon, label };
}

export function WorkspaceChip({
  id,
  name,
  archived,
}: {
  id: string | null;
  name: string;
  archived?: boolean;
}) {
  const { icon, label } = useWorkspaceMark(useBoardWorkspace(id));
  const title = label ? `${name}, ${label}` : name;
  const content = (
    <>
      {icon}
      <span>{name}</span>
    </>
  );
  if (!id || archived)
    return (
      <LabelPill size="sm" title={name}>
        {content}
      </LabelPill>
    );
  return (
    <LabelPill size="sm" asChild>
      <a
        href={linkToWorkspace({ workspaceId: id })}
        aria-label={`Open workspace, ${title}`}
        title={title}
        onClick={onPlainClick(() => showWorkspace(id))}
      >
        {content}
      </a>
    </LabelPill>
  );
}
