import type { ReportedOrigin } from "@shared/protocol-types";
import { chipClass } from "@/shared/lib/chip";
import { cn } from "@/shared/lib/utils";
import { useSession } from "../api/session.queries";
import { chatReference } from "../lib/chatReference";
import { openChat } from "../lib/openChat";
import { useWorkspacesByRepo } from "@/features/workspace/api/workspace.queries";
import { useWorkspaceStore } from "@/features/workspace/store";

export function SentFrom({ origin }: { origin: ReportedOrigin }) {
  return <OriginCaption origin={origin} caption="Sent from" className="justify-end" />;
}

export function OriginCaption({
  origin,
  caption,
  className,
}: {
  origin: ReportedOrigin;
  caption: string;
  className?: string;
}) {
  // A newer engine's kind arrives intact: read only the fields this build knows, as strings.
  const name = "name" in origin && typeof origin.name === "string" ? origin.name : undefined;
  let source;
  if (origin.kind === "session" && typeof origin.sessionId === "string") {
    source = <ChatName sessionId={origin.sessionId} name={name} />;
  } else if (origin.kind === "assistant" && name) {
    source = (
      <span className="truncate" title={name}>
        {name}
      </span>
    );
  } else return null;
  return (
    <div className={cn("text-muted-foreground flex min-w-0 items-center gap-1 text-xs", className)}>
      <span className="shrink-0">{caption}</span> {source}
    </div>
  );
}

export function ChatName({
  sessionId,
  name,
  link,
}: {
  sessionId: string;
  name?: string;
  /** What the person wrote, shown as it is when the chat cannot be opened here. */
  link?: string;
}) {
  const { data: session } = useSession(sessionId);
  const { data: groups } = useWorkspacesByRepo();
  const selected = useWorkspaceStore((state) => state.selectedWorkspaceId);
  const workspace = groups
    ?.flatMap((group) => group.workspaces)
    .find((w) => w.id === session?.workspace_id);
  const { label, canOpen } = chatReference(workspace, session, workspace?.id === selected, name);
  if (!canOpen || !workspace)
    return link ? (
      link
    ) : (
      <span className="truncate" title={label}>
        {label}
      </span>
    );
  return (
    <button
      type="button"
      title={label}
      onClick={() => openChat(workspace.id, sessionId)}
      className={chipClass}
    >
      {label}
    </button>
  );
}
