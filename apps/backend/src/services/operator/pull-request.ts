import { statSync } from "node:fs";
import { join } from "node:path";
import { quoted, type CallScope, type Entry } from "@zvada/agent-server/operator";
import type { PRStatus } from "@shared/types/github";
import { getWorkspaceRaw } from "../../db";
import { getDatabase } from "../../lib/database";
import { getPrStatus, withLookupPlace } from "../gh.service";
import { epochMs } from "./host";

const problems = {
  gh_not_installed: "GitHub CLI (gh) is not installed",
  gh_not_authenticated: "GitHub CLI (gh) is not signed in",
  timeout: "GitHub CLI timed out",
  no_remote: "no Git remote",
  unknown: undefined,
};

function details(pr: PRStatus) {
  const number = Number.isSafeInteger(pr.pr_number) ? ` #${pr.pr_number}` : "";
  const state = `pull request${number} ${pr.pr_state}`;
  if (pr.pr_state !== "open") return state;
  const review = pr.review_status;
  return [
    state,
    pr.is_draft ? "draft" : "not a draft",
    review && review !== "none" ? review.replace("_", " ") : "no review decision",
    pr.has_conflicts ? "conflicts" : "no conflicts reported",
    `checks ${pr.ci_status ?? "unknown"}`,
  ].join(" · ");
}

function answer(workspaceId: string, pr: PRStatus | string | undefined) {
  const unchecked = (reason?: string) =>
    [reason, savedPullRequest(workspaceId) ?? "could not check for a pull request"]
      .filter(Boolean)
      .join(" · ");
  if (typeof pr === "string") return unchecked(pr);
  if (pr?.has_pr) {
    return [details(pr), pr.pr_url && quoted(pr.pr_url), "checked now"].filter(Boolean).join("\n");
  }
  if (pr?.conclusive && !pr.error) return "no pull request · checked now";
  const problem = pr?.no_remote ? "no_remote" : pr?.error;
  return unchecked(problem ? problems[problem] : undefined);
}

function savedPullRequest(workspaceId: string) {
  const saved = getWorkspaceRaw(getDatabase(), workspaceId);
  if (!saved?.pr_state) {
    if (saved?.pr_url && Number.isSafeInteger(saved.pr_number) && saved.pr_checked_at === null) {
      return `linked pull request #${saved.pr_number} · not yet checked · ${quoted(saved.pr_url)}`;
    }
    return;
  }
  const savedAt = epochMs(saved.pr_checked_at);
  const minutes = savedAt === undefined ? undefined : Math.floor((Date.now() - savedAt) / 60_000);
  const age =
    minutes === undefined
      ? "at an unknown time"
      : minutes < 1
        ? "less than a minute ago"
        : minutes < 60
          ? `${minutes}m ago`
          : `${Math.floor(minutes / 60)}h ago`;
  const facts = details({
    has_pr: true,
    pr_state: saved.pr_state,
    pr_number: saved.pr_number ?? undefined,
    is_draft: !!saved.pr_is_draft,
    review_status: saved.pr_review_status ?? undefined,
    has_conflicts: !!saved.pr_has_conflicts,
    ci_status: saved.pr_ci_status ?? undefined,
  });
  return [`not checked now · saved ${age}`, facts, saved.pr_url && quoted(saved.pr_url)]
    .filter(Boolean)
    .join(" · ");
}

const OUT_OF_TIME = "this call ran out of time";

// A read must not persist a snapshot or advance this workspace's workflow status.
async function lookup(root: string, stopped: () => boolean) {
  // The caller can be gone before this has a place.
  if (stopped()) return OUT_OF_TIME;
  try {
    // A local workspace is a linked worktree, so its .git is a file.
    // Without that file, Git can answer for the enclosing project.
    if (!statSync(join(root, ".git"), { throwIfNoEntry: false })?.isFile())
      return "no local checkout";
    return await getPrStatus(root);
  } catch {
    return undefined;
  }
}

export async function workspacePullRequests(
  sessions: string[],
  find: (ref: string) => Promise<Entry>,
  call: CallScope
) {
  // The operator cuts off a read one second after its deadline. Use that grace to return the blocks.
  const end = Promise.withResolvers<typeof OUT_OF_TIME>();
  let ended = false;
  const stopped = () => ended || Date.now() >= call.deadline;
  function stop() {
    ended = true;
    end.resolve(OUT_OF_TIME);
  }
  const timer = setTimeout(stop, Math.max(0, call.deadline - Date.now()));
  call.signal?.addEventListener("abort", stop);
  if (call.signal?.aborted) stop();

  const check = (root?: string) =>
    root
      ? Promise.race([withLookupPlace(() => lookup(root, stopped)), end.promise])
      : "no local checkout";

  try {
    // Each find lists all sessions. Resolve distinct references in sequence before any lookup.
    const refs = new Set(sessions);
    const entries = new Map<string, Entry>();
    let unread = refs.size;
    for (const ref of refs) {
      if (stopped()) break;
      const entry = await Promise.race([find(ref), end.promise]);
      if (entry === OUT_OF_TIME) break;
      entries.set(entry.workspace.id, entry);
      unread--;
    }
    call.signal?.throwIfAborted();
    const blocks = await Promise.all(
      Array.from(entries.values(), async ({ root, workspace, project }) => {
        const heading = quoted(workspace.name) + (project ? ` in ${quoted(project.name)}` : "");
        const result = await check(root);
        call.signal?.throwIfAborted();
        return `${heading}\n${answer(workspace.id, result)}`;
      })
    );
    if (unread) {
      blocks.push(
        `${unread} session reference${unread === 1 ? " was" : "s were"} not read because this call ran out of time.`
      );
    }
    return blocks.join("\n\n");
  } finally {
    stop();
    clearTimeout(timer);
    call.signal?.removeEventListener("abort", stop);
  }
}
