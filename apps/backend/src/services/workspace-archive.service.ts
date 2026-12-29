import { stat } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import type { Origin } from "@zvada/agent-server/protocol";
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
  markArchived,
  markRestored,
  repoRemoval,
  retireWorkspaceAttempt,
  rollbackCloudRestore,
} from "./workspace-lifecycle";
import { stopWorkspaceSetup } from "./project-environment.service";
import { invalidate } from "./query-engine";
import { closeWorkspaceTerminals } from "./terminals.service";
import { autoProgressStatus } from "./workspace-status.service";

/**
 * Every caller archives the same way. Cloud archive preserves its recovery
 * data. `check`, when given, runs in the queue right before the update, with
 * no await between, and may refuse it (the operator's host re-reads its
 * archive eligibility there).
 */
export function archiveWorkspace(
  workspaceId: string,
  check?: () => void,
  by?: Origin | null
): Promise<void> {
  return changeWorkspaceState(workspaceId, async () => {
    const workspace = getWorkspaceRaw(getDatabase(), workspaceId);
    if (!workspace) throw new NotFoundError("Workspace not found");
    if (workspace.state === "archived") {
      check?.();
      return;
    }
    if (workspace.kind === "cloud" && workspace.provider_workspace_id) {
      // Confirm suspension before advertising the workspace as closed.
      await pauseCloudWorkspace({
        ...workspace,
        provider_workspace_id: workspace.provider_workspace_id,
      });
    }

    check?.();
    if (!markArchived(workspace, encodeOrigin(by))) return;
    // The individual archive has committed even if the workflow update fails.
    try {
      autoProgressStatus(workspaceId, "done", { force: true });
    } finally {
      await finishArchive([workspace]);
    }
  });
}

export function reviewRepoRemoval(repoId: string, includeOpen = false) {
  const review = repoRemoval(repoId, holdingTurn, includeOpen);
  // An idle chat can still have a paused send. Archiving discards its queue.
  for (const { id } of review.chats) {
    const queue = queuedMessages(id);
    if (queue.items.length)
      throw new ConflictError(
        "Send or remove the queued messages in this project before archiving."
      );
    if (queue.limit?.continues)
      throw new ConflictError(
        "A chat is scheduled to continue. Cancel it or wait for it to finish."
      );
  }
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
        for (const workspace of open) {
          markArchived(workspace, null);
          autoProgressStatus(workspace.id, "done", { force: true });
        }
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
    try {
      if (getWorkspaceRaw(getDatabase(), workspaceId)?.status === "done") {
        autoProgressStatus(workspaceId, "in-progress", { force: true });
      }
    } finally {
      invalidate(["workspaces", "sessions"]);
    }
  });
}
