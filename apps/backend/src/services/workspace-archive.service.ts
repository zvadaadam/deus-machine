import { stat } from "node:fs/promises";
import type { Origin } from "@zvada/agent-server/protocol";
import {
  encodeOrigin,
  getSessionsByWorkspaceId,
  getWorkspaceForMiddleware,
  getWorkspaceRaw,
} from "../db";
import { getDatabase } from "../lib/database";
import { NotFoundError, ValidationError } from "../lib/errors";
import { computeWorkspacePath } from "../middleware/workspace-loader";
import { closeBrowserSession } from "./agent";
import {
  pauseCloudWorkspace,
  wakeCloudWorkspaceWithFeedback,
} from "./cloud-workspace-init.service";
import {
  changeWorkspaceState,
  markArchived,
  markRestored,
  retireWorkspaceAttempt,
  rollbackCloudRestore,
} from "./workspace-lifecycle";
import { stopWorkspaceSetup } from "./project-environment.service";
import { invalidate } from "./query-engine";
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
    const done = retireWorkspaceAttempt(workspaceId);
    const closedBrowsers =
      workspace.kind !== "cloud"
        ? Promise.allSettled(
            getSessionsByWorkspaceId(getDatabase(), workspaceId).map((session) =>
              closeBrowserSession(session.id)
            )
          )
        : Promise.resolve();
    try {
      const stopped = stopWorkspaceSetup(workspaceId);
      autoProgressStatus(workspaceId, "done", { force: true });
      await stopped;
      await closedBrowsers;
    } finally {
      if (workspace.kind !== "cloud") await done;
      invalidate(["workspaces"]);
    }
  });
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
