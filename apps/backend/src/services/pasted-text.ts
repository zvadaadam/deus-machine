import { createHash } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AgentInput, PartInput } from "@zvada/agent-server/protocol";
import {
  PASTE_INLINE_MAX_BYTES,
  buildPastedTextPreview,
  formatByteSize,
  formatPastedTextStats,
  hasPastedTextTag,
  parsePastedTextTags,
  safePasteFilename,
  serializePastedTextTag,
  utf8ByteLength,
  type ParsedPastedText,
  type PastedTextKind,
} from "@shared/pasted-text";
import { toEngineInput } from "./agent/run-config";

const PASTES_DIR = ".context/pastes";

function contentHash(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function relativePastePath(title: string, kind: PastedTextKind, content: string): string {
  return `${PASTES_DIR}/${safePasteFilename(title, kind, contentHash(content))}`;
}

function materializedPasteBody(relPath: string, paste: ParsedPastedText): string {
  const { preview, truncated } = buildPastedTextPreview(paste.content);
  const stats = formatPastedTextStats(paste.lines, paste.bytes) || formatByteSize(paste.bytes);
  const tail = truncated ? `\n… (truncated; read full file at ${relPath})` : "";
  return `Saved to ${relPath} (${stats}). Read that file for the full content.\nPreview (first 15 lines):\n${preview}${tail}`;
}

async function hasExistingDirectory(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Materialize a large pasted text into `<workspacePath>/.context/pastes/<safe-name>.txt`.
 * Returns the workspace-relative POSIX path, or `null` if `workspacePath` does not exist on disk.
 */
export async function materializePasteFile(
  workspacePath: string | null | undefined,
  content: string,
  meta: { title: string; kind: PastedTextKind }
): Promise<string | null> {
  if (!workspacePath) return null;
  if (!(await hasExistingDirectory(workspacePath))) return null;
  const relPath = relativePastePath(meta.title, meta.kind, content);
  const dir = path.join(workspacePath, PASTES_DIR);
  const fullPath = path.join(workspacePath, relPath);
  await mkdir(dir, { recursive: true });
  await writeFile(fullPath, content, "utf8");
  return relPath;
}

async function rewriteTextSegment(
  text: string,
  workspacePath: string | null | undefined,
  writeToDisk: boolean
): Promise<string> {
  if (!hasPastedTextTag(text)) return text;
  const segments = parsePastedTextTags(text);
  let changed = false;
  const out: string[] = [];
  for (const seg of segments) {
    if (seg.type === "text") {
      out.push(seg.text);
      continue;
    }
    const { paste } = seg;
    const actualBytes = utf8ByteLength(paste.content);
    if (paste.path || actualBytes <= PASTE_INLINE_MAX_BYTES) {
      out.push(serializePastedTextTag(paste));
      continue;
    }
    const relPath = writeToDisk
      ? await materializePasteFile(workspacePath, paste.content, {
          title: paste.title,
          kind: paste.kind,
        })
      : relativePastePath(paste.title, paste.kind, paste.content);
    if (!relPath) {
      out.push(serializePastedTextTag(paste));
      continue;
    }
    changed = true;
    out.push(
      serializePastedTextTag({
        title: paste.title,
        kind: paste.kind,
        lines: paste.lines,
        bytes: actualBytes,
        path: relPath,
        truncated: true,
        content: materializedPasteBody(relPath, { ...paste, bytes: actualBytes }),
      })
    );
  }
  return changed ? out.join("") : text;
}

/**
 * Materialize any oversized `<pasted-text>` (> 4 KiB) in a local chat message into
 * `<workspacePath>/.context/pastes/` so giant logs never blow up the agent's context window.
 */
export async function materializeLocalChatPastedTexts(
  content: string,
  workspacePath: string | null | undefined
): Promise<string> {
  if (!workspacePath || !hasPastedTextTag(content)) return content;
  const input = toEngineInput(content);
  if (typeof input === "string") {
    return rewriteTextSegment(input, workspacePath, true);
  }
  let changed = false;
  const parts: PartInput[] = [];
  for (const part of input) {
    if (part.type === "text" && hasPastedTextTag(part.text)) {
      const next = await rewriteTextSegment(part.text, workspacePath, true);
      if (next !== part.text) changed = true;
      parts.push({ ...part, text: next });
    } else {
      parts.push(part);
    }
  }
  return changed ? JSON.stringify(parts) : content;
}

/** Deterministic dry-run counterpart (no disk writes) used by `matchesEcho` for idempotent retries. */
export function dryRunMaterializeAgentInput(input: AgentInput): AgentInput {
  const rewriteSync = (text: string): string => {
    if (!hasPastedTextTag(text)) return text;
    const segments = parsePastedTextTags(text);
    let changed = false;
    const out: string[] = [];
    for (const seg of segments) {
      if (seg.type === "text") {
        out.push(seg.text);
        continue;
      }
      const { paste } = seg;
      const actualBytes = utf8ByteLength(paste.content);
      if (paste.path || actualBytes <= PASTE_INLINE_MAX_BYTES) {
        out.push(serializePastedTextTag(paste));
        continue;
      }
      changed = true;
      const relPath = relativePastePath(paste.title, paste.kind, paste.content);
      out.push(
        serializePastedTextTag({
          title: paste.title,
          kind: paste.kind,
          lines: paste.lines,
          bytes: actualBytes,
          path: relPath,
          truncated: true,
          content: materializedPasteBody(relPath, { ...paste, bytes: actualBytes }),
        })
      );
    }
    return changed ? out.join("") : text;
  };
  if (typeof input === "string") return rewriteSync(input);
  let changed = false;
  const next = input.map((part) => {
    if (part.type !== "text" || !hasPastedTextTag(part.text)) return part;
    const rewritten = rewriteSync(part.text);
    if (rewritten !== part.text) changed = true;
    return { ...part, text: rewritten };
  });
  return changed ? next : input;
}
