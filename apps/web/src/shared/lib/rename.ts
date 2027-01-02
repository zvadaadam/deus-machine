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
  if (!parsed.success) return { status: "invalid", error: parsed.error.issues[0]!.message };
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
