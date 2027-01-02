import { stat } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import type { Origin } from "@zvada/agent-server/protocol";
import type { WorkspaceStatus } from "@shared/enums";
import { getWorkspaceDisplayName } from "@shared/lib/workspace-name";
import {
  encodeOrigin,
  getSessionsByWorkspaceId,
  getWorkspaceForMiddleware,
  getWorkspaceRaw,
  type WorkspaceRow,
} from "../db";
import { getDatabase } from "../lib/database";
import { ConflictError, NotFoundError, ValidationError } from "../lib/errors";
import { computeWorkspacePath } from "../middleware/workspace-loader";
import { closeBrowserSession } from "./agent";
import { holdingTurn } from "./agent/chat-turn";
import { queuedMessages } from "./agent/queue";
import {
  pauseCloudWorkspace,
  wakeCloudWorkspaceWithFeedback,
} from "./cloud-workspace-init.service";
import { deviceHub } from "./device-hub";
import { shutDownArchivedSimulators } from "./device-hub/devices";
import {
  changeWorkspaceState,
  isSettingUp,
  markArchived,
  markRestored,
  repoRemoval,
  retireWorkspaceAttempt,
  rollbackCloudRestore,
} from "./workspace-lifecycle";
import { stopWorkspaceSetup } from "./project-environment.service";
import { invalidate } from "./query-engine";
import { closeWorkspaceTerminals } from "./terminals.service";

/**
 * Every caller archives the same way. Cloud archive preserves its recovery
 * data. `check`, when given, may refuse the workspace as it stands: before
 * anything is done to it, and again right before the update, with no await
 * between (the operator's host re-reads its archive eligibility there).
 */
export function archiveWorkspace(
  workspaceId: string,
  check?: (workspace: WorkspaceRow) => void,
  by?: Origin | null
): Promise<void> {
  const read = () => {
    const workspace = getWorkspaceRaw(getDatabase(), workspaceId);
    if (!workspace) throw new NotFoundError("Workspace not found");
    check?.(workspace);
    return workspace;
  };
  return changeWorkspaceState(workspaceId, async () => {
    let workspace = read();
    if (workspace.state === "archived") return;
    if (workspace.kind === "cloud" && workspace.provider_workspace_id) {
      // Confirm suspension before advertising the workspace as closed.
      await pauseCloudWorkspace({
        ...workspace,
        provider_workspace_id: workspace.provider_workspace_id,
      });
      workspace = read();
    }
    if (!markArchived(workspace, encodeOrigin(by))) return;
    await finishArchive([workspace]);
  });
}

/** An idle chat can still have a paused send. Archiving discards its queue. */
function requireEmptyQueues(chats: readonly { id: string }[], place: string) {
  for (const { id } of chats) {
    const queue = queuedMessages(id);
    if (queue.items.length)
      throw new ConflictError(`Send or remove the queued messages in ${place} before archiving.`);
    if (queue.limit?.continues)
      throw new ConflictError(
        `A chat in ${place} is scheduled to continue. Cancel it or wait for it to finish.`
      );
  }
}

/**
 * The `check` for a workspace archived with others because it is finished. Nobody looks at it on its own,
 * so it must still have the status they were listed under, and nothing in it may be lost.
 */
export function requireFinished(workspace: WorkspaceRow, status: WorkspaceStatus) {
  const name = `“${getWorkspaceDisplayName(workspace)}”`;
  if (workspace.state === "archived" || workspace.status !== status)
    throw new ConflictError(`${name} moved to another group before it could be archived.`);
  if (isSettingUp(workspace))
    throw new ConflictError(`Wait for setup in ${name} to finish before archiving.`);
  const chats = getSessionsByWorkspaceId(getDatabase(), workspace.id);
  if (chats.some(({ id }) => holdingTurn(id)))
    throw new ConflictError(`A chat in ${name} is still active. Stop it or wait for it to finish.`);
  requireEmptyQueues(chats, name);
}

export function reviewRepoRemoval(repoId: string, includeOpen = false) {
  const review = repoRemoval(repoId, holdingTurn, includeOpen);
  requireEmptyQueues(review.chats, "this project");
  return review;
}

export function archiveRepoWorkspaces(repoId: string, workspaceIds: string[]): Promise<void> {
  return changeWorkspaceState(workspaceIds, async () => {
    // Nothing can start between the eligibility check and the last archive.
    const archived = getDatabase()
      .transaction(() => {
        const { open } = reviewRepoRemoval(repoId, true);
        const currentIds = open.map(({ id }) => id);
        if (!isDeepStrictEqual(currentIds, workspaceIds)) {
          throw new ConflictError("The open workspaces changed. Review the project again.");
        }
        for (const workspace of open) markArchived(workspace, null);
        return open;
      })
      .immediate();
    await finishArchive(archived);
  });
}

async function finishArchive(workspaces: Pick<WorkspaceRow, "id" | "kind">[]) {
  try {
    const local = workspaces.filter((w) => w.kind === "worktree");
    if (local.length)
      shutDownArchivedSimulators(
        deviceHub,
        local.map((w) => w.id)
      );
    await Promise.all(
      workspaces.map(async ({ id, kind }) => {
        closeWorkspaceTerminals(id);
        const done = retireWorkspaceAttempt(id);
        if (kind === "cloud") return stopWorkspaceSetup(id);
        const closed = Promise.allSettled(
          getSessionsByWorkspaceId(getDatabase(), id).map((session) =>
            closeBrowserSession(session.id)
          )
        );
        await Promise.all([stopWorkspaceSetup(id), done, closed]);
      })
    );
  } finally {
    invalidate(["workspaces"]);
  }
}

export function wakeWorkspace(workspaceId: string) {
  return changeWorkspaceState(workspaceId, async () => {
    const workspace = getWorkspaceRaw(getDatabase(), workspaceId);
    if (!workspace) throw new NotFoundError("Workspace not found");
    if (workspace.kind !== "cloud" || !workspace.provider_workspace_id) {
      throw new ValidationError("Not a cloud workspace");
    }
    if (workspace.state === "archived") {
      throw new ValidationError("Workspace is archived — unarchive it first");
    }
    return wakeCloudWorkspaceWithFeedback({
      ...workspace,
      provider_workspace_id: workspace.provider_workspace_id,
    });
  });
}

async function localCheckoutExists(workspacePath: string): Promise<boolean> {
  if (!workspacePath) return false;
  try {
    return (await stat(workspacePath)).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

export function unarchiveWorkspace(workspaceId: string): Promise<void> {
  return changeWorkspaceState(workspaceId, async () => {
    const db = getDatabase();
    const current = getWorkspaceRaw(db, workspaceId);
    if (!current) throw new NotFoundError("Workspace not found");
    if (current.state !== "archived") return;
    const hasLocalCheckout =
      current.kind !== "cloud" && current.current_session_id !== null
        ? await localCheckoutExists(
            computeWorkspacePath(getWorkspaceForMiddleware(db, workspaceId) ?? current)
          )
        : true;
    const workspace = markRestored(workspaceId, hasLocalCheckout);
    if (!workspace) return;
    if (workspace.kind === "cloud" && workspace.provider_workspace_id) {
      try {
        const result = await wakeCloudWorkspaceWithFeedback({
          ...workspace,
          provider_workspace_id: workspace.provider_workspace_id,
        });
        // A failed status refresh can still leave the computer serving.
        if (!result.ok && result.status !== "running") {
          throw new Error(result.error || "Could not wake the cloud machine. Try again.");
        }
      } catch (err) {
        rollbackCloudRestore(workspaceId);
        // It was open to every window while the computer was being woken.
        closeWorkspaceTerminals(workspaceId);
        throw err;
      }
    }
    invalidate(["workspaces", "sessions"]);
  });
}
