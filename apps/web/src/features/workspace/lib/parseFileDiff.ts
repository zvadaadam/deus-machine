import { getSingularPatch, parseDiffFromFile } from "@pierre/diffs";
import type { FileDiffMetadata } from "@pierre/diffs";
import type { FileDiff as WorkspaceFileDiff } from "@shared/api/workspaces";
import type { FileChange } from "@shared/types/workspace";
import { DIFF_COLLAPSED_CONTEXT_THRESHOLD } from "@/shared/lib/diffOptions";

/** Mirrors Pierre's `getHunkSideEndBoundary`: consumed-file end index for a hunk side. */
function hunkSideEndBoundary(start: number, count: number): number {
  return start - (count === 0 ? 0 : 1) + count;
}

/** Parse a workspace file diff payload into Pierre's FileDiffMetadata. */
export function parseFileDiff(
  fileChange: FileChange,
  data?: WorkspaceFileDiff
): FileDiffMetadata | null {
  if (!data || data.diff.trim().length === 0) return null;
  const { file, previous_path, status } = fileChange;
  const { old_content, new_content } = data;
  let parsed: FileDiffMetadata | undefined;
  if (old_content != null && new_content != null && old_content !== new_content) {
    try {
      const full = parseDiffFromFile(
        { name: previous_path ?? file, contents: old_content },
        { name: file, contents: new_content }
      );
      if (full.hunks.length) parsed = full;
    } catch (error) {
      console.warn("Failed to generate full diff, falling back to patch diff", error);
    }
  }
  try {
    // Pierre needs an unquoted diff --git header to read the hunks. Git supplies both names separately.
    parsed ??= getSingularPatch(
      data.diff.replace(/^diff --git [^\n]*/, "diff --git a/file b/file")
    );
    const types = {
      added: "new",
      modified: "change",
      deleted: "deleted",
      renamed:
        parsed.hunks.length || parsed.type === "rename-changed" ? "rename-changed" : "rename-pure",
    } as const;
    return { ...parsed, name: file, prevName: previous_path, type: types[status] };
  } catch (error) {
    console.warn("Failed to parse patch diff", error);
    return null;
  }
}

/**
 * Pure check matching Pierre's `isPartial === false` and `collapsedContextThreshold`
 * layout semantics: returns true only when at least one leading, inter-hunk, or
 * trailing unchanged gap exceeds `collapsedContextThreshold` and is actually hidden.
 */
export function canExpandDiff(
  fileDiff: FileDiffMetadata | null,
  collapsedContextThreshold = DIFF_COLLAPSED_CONTEXT_THRESHOLD
): boolean {
  if (!fileDiff || fileDiff.isPartial || fileDiff.hunks.length === 0) return false;
  if (fileDiff.hunks.some((hunk) => hunk.collapsedBefore > collapsedContextThreshold)) return true;
  if (fileDiff.additionLines.length === 0 || fileDiff.deletionLines.length === 0) return false;

  const lastHunk = fileDiff.hunks[fileDiff.hunks.length - 1];
  const additionRemaining =
    fileDiff.additionLines.length -
    hunkSideEndBoundary(lastHunk.additionStart, lastHunk.additionCount);
  const deletionRemaining =
    fileDiff.deletionLines.length -
    hunkSideEndBoundary(lastHunk.deletionStart, lastHunk.deletionCount);
  const trailingRemaining =
    additionRemaining > 0 && deletionRemaining > 0
      ? Math.min(additionRemaining, deletionRemaining)
      : 0;

  return trailingRemaining > collapsedContextThreshold;
}
