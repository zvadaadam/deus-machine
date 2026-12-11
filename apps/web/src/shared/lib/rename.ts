import { match } from "ts-pattern";
import { api } from "@shared/api";
import { TitleSchema } from "@shared/title";
import type { getRuntimeClient } from "@/platform/ws";

export type RenameTarget =
  | { kind: "workspace"; id: string }
  | { kind: "chat"; id: string }
  | { kind: "board"; id: string };

type RenameCaller = {
  call: ReturnType<typeof getRuntimeClient>["call"];
};

type RenameCheck =
  | { status: "invalid"; error: string }
  | { status: "unchanged" }
  | { status: "valid"; title: string };

export function checkRename(rawValue: string, currentTitle?: string | null): RenameCheck {
  const parsed = TitleSchema.safeParse(rawValue);
  if (!parsed.success) {
    return {
      status: "invalid",
      error: parsed.error.issues[0]?.message ?? "Give the chat or workspace a name",
    };
  }
  const title = parsed.data;
  if (currentTitle != null && title === currentTitle.trim()) {
    return { status: "unchanged" };
  }
  return { status: "valid", title };
}

export async function saveRename(caller: RenameCaller, target: RenameTarget, title: string) {
  await match(target)
    .with({ kind: "workspace" }, ({ id }) =>
      caller.call(api.updateWorkspaceTitle, { workspaceId: id, title })
    )
    .with({ kind: "chat" }, ({ id }) =>
      caller.call(api.updateSessionTitle, { sessionId: id, title })
    )
    .with({ kind: "board" }, ({ id }) => caller.call(api.renameBoard, { boardId: id, name: title }))
    .exhaustive();
}

/** Validate and persist a workspace or chat rename via the supplied host caller. */
export async function applyRename(
  caller: RenameCaller,
  target: RenameTarget,
  rawValue: string,
  currentTitle?: string | null
): Promise<
  | { status: "invalid"; error: string }
  | { status: "unchanged" }
  | { status: "renamed"; title: string }
> {
  const checked = checkRename(rawValue, currentTitle);
  if (checked.status !== "valid") return checked;
  await saveRename(caller, target, checked.title);
  return { status: "renamed", title: checked.title };
}
