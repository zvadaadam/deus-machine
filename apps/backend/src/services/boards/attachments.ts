import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BOARD_MEDIA_SUFFIX } from "@shared/schema";
import type { z } from "zod";
import {
  BOARD_HTML_MAX_BYTES,
  BOARD_TEXT_MAX_BYTES,
  extractHtmlTitle,
  isTextAttachment,
  type BoardAttachment,
  type BoardAttachmentText,
  type boardImageUpload,
  type boardTextUpload,
} from "@shared/boards";
import { classifyPastedText, isPastedTextKind, type PastedTextKind } from "@shared/pasted-text";
import { canonicalDatabaseFile, getDatabase } from "../../lib/database";
import { NotFoundError, ValidationError } from "../../lib/errors";
import { loadWorkspace } from "../../middleware/workspace-loader";
import { resolveWorkspaceFile } from "../files.service";

export type BoardImageUpload = z.infer<typeof boardImageUpload>;
export type BoardTextUpload = z.infer<typeof boardTextUpload>;
export type StagedAttachment = BoardAttachment & { digest: string };
const memoryDirectory = path.join(tmpdir(), "deus-board-" + randomUUID());
const staging = new Set<string>();

function directory() {
  const db = canonicalDatabaseFile();
  return db === ":memory:" ? memoryDirectory : db + BOARD_MEDIA_SUFFIX;
}

async function prune() {
  const dir = directory();
  const entries = await readdir(dir, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  );
  if (!entries.length) return;
  const exists = getDatabase().prepare("SELECT 1 FROM board_attachments WHERE id = ?");
  for (const entry of entries) {
    if (
      entry.isFile() &&
      /^[\da-f-]{36}$/i.test(entry.name) &&
      !staging.has(entry.name) &&
      !exists.get(entry.name)
    )
      await rm(path.join(dir, entry.name), { force: true });
  }
}

// After a project deletion or a crash between staging and commit, reclaim unreferenced bytes.
export function pruneBoardAttachments() {
  void prune().catch((error) => console.warn("[Boards] Could not clean up attachments", error));
}

function mediaType(data: Buffer, imageOnly = false) {
  const tag = (start: number, end: number) => data.toString("latin1", start, end);
  if (data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png";
  if (tag(0, 3) === "\xff\xd8\xff") return "image/jpeg";
  if (/^GIF8[79]a$/.test(tag(0, 6))) return "image/gif";
  if (tag(0, 4) === "RIFF" && tag(8, 12) === "WEBP") return "image/webp";
  if (tag(4, 8) === "ftyp") {
    const brand = tag(8, 12);
    if (brand === "avif" || brand === "avis") return "image/avif";
    if (/^(iso[m2-9a-d]|mp4[12]|avc1|M4V |dash|MSNV|msnv)$/.test(brand)) return "video/mp4";
  }
  if (data.readUInt32BE(0) === 0x1a45dfa3) return "video/webm";
  throw new ValidationError(
    imageOnly
      ? "Attach a PNG, JPEG, GIF, or WebP image."
      : "Attach a PNG, JPEG, GIF, WebP, AVIF, MP4, WebM, or HTML file."
  );
}

const utf8Fatal = new TextDecoder("utf-8", { fatal: true });

function validateHtmlAttachment(data: Buffer): string {
  if (data.length === 0) throw new ValidationError("HTML artifact is empty.");
  if (data.length > BOARD_HTML_MAX_BYTES)
    throw new ValidationError("HTML artifacts must be 2 MiB or smaller.");
  if (data.includes(0)) throw new ValidationError("HTML artifacts must be valid UTF-8 text.");
  let text: string;
  try {
    text = utf8Fatal.decode(data);
  } catch {
    throw new ValidationError("HTML artifacts must be valid UTF-8 text.");
  }
  if (!/<[a-z!/][^>]*>/i.test(text))
    throw new ValidationError("HTML artifacts must contain valid HTML markup.");
  return text;
}

function validateTextAttachment(data: Buffer): string {
  if (data.length === 0) throw new ValidationError("Pasted text cannot be empty.");
  if (data.length > BOARD_TEXT_MAX_BYTES)
    throw new ValidationError("Each pasted text must be 2 MiB or smaller.");
  if (data.includes(0)) throw new ValidationError("Pasted text must be valid UTF-8 text.");
  try {
    return utf8Fatal.decode(data);
  } catch {
    throw new ValidationError("Pasted text must be valid UTF-8 text.");
  }
}

async function workspaceMedia(workspaceId: string, relative: string) {
  const { workspacePath } = loadWorkspace(workspaceId);
  if (!workspacePath || path.isAbsolute(relative))
    throw new ValidationError("Attach a relative path in the selected local workspace.");
  const { realPath } = await resolveWorkspaceFile(workspacePath, relative);
  const handle = await open(
    realPath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const info = await handle.stat();
    if (!info.isFile())
      throw new ValidationError("Each attachment must be a file of at most 64 MB.");
    const isHtml = /\.html?$/i.test(relative);
    if (isHtml && info.size > BOARD_HTML_MAX_BYTES)
      throw new ValidationError("HTML artifacts must be 2 MiB or smaller.");
    if (info.size > 64 * 1024 * 1024)
      throw new ValidationError("Each attachment must be a file of at most 64 MB.");
    // Bound the copy even if a recording is still being written.
    const data = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset);
      if (!bytesRead) throw new ValidationError("The file changed while attaching it.");
      offset += bytesRead;
    }
    return { data, name: path.basename(relative) };
  } finally {
    await handle.close();
  }
}

/** Stage private files first. Only the message transaction makes them addressable. */
export async function withAttachments<T extends { created: boolean }>(
  source:
    | { images?: BoardImageUpload[]; texts?: BoardTextUpload[] }
    | { workspaceId: string; paths: string[] },
  commit: (files: StagedAttachment[]) => T
): Promise<T> {
  const dir = directory();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const files: StagedAttachment[] = [];
  let keep = false;
  try {
    async function stage(data: Buffer, name: string, expectedType?: string) {
      const isHtmlFile = !expectedType && /\.html?$/i.test(name);
      let mimeType: string;
      let resolvedName = name;
      let lineCount: number | undefined;
      let textKind: PastedTextKind | undefined;
      if (expectedType === "text/plain") {
        const text = validateTextAttachment(data);
        const meta = classifyPastedText(text);
        mimeType = "text/plain";
        resolvedName = (name.trim() || meta.title).slice(0, 255);
        lineCount = meta.lines;
        textKind = meta.kind;
      } else if (isHtmlFile) {
        validateHtmlAttachment(data);
        mimeType = "text/html";
      } else {
        if (data.length < 12) throw new ValidationError("Invalid media file.");
        mimeType = mediaType(data, Boolean(expectedType));
        if (expectedType && mimeType !== expectedType)
          throw new ValidationError("The image does not match its declared format.");
      }
      const id = randomUUID();
      staging.add(id);
      files.push({
        id,
        name: resolvedName,
        mimeType,
        sizeBytes: data.length,
        ...(lineCount !== undefined && { lineCount }),
        ...(textKind !== undefined && { textKind }),
        digest: createHash("sha256").update(data).digest("hex"),
      });
      await writeFile(path.join(dir, id), data, { flag: "wx", mode: 0o600 });
    }
    if ("paths" in source) {
      for (const relative of source.paths) {
        const { data, name } = await workspaceMedia(source.workspaceId, relative);
        await stage(data, name);
      }
    } else {
      for (const image of source.images ?? [])
        await stage(Buffer.from(image.data, "base64"), image.name, image.mimeType);
      for (const item of source.texts ?? [])
        await stage(Buffer.from(item.content, "utf8"), item.name ?? "", "text/plain");
    }
    const result = commit(files);
    keep = result.created;
    return result;
  } finally {
    for (const file of files) staging.delete(file.id);
    if (!keep) await Promise.all(files.map((file) => rm(path.join(dir, file.id), { force: true })));
  }
}

export async function resolveBoardAttachment(id: string) {
  const row = getDatabase()
    .prepare<
      [string],
      { mime_type: string }
    >("SELECT mime_type FROM board_attachments WHERE id = ?")
    .get(id);
  if (!row) throw new NotFoundError("Attachment not found");
  const realPath = path.join(directory(), id);
  return {
    realPath,
    source: { kind: "boardAttachment" as const, path: id },
    stat: await stat(realPath),
    type: row.mime_type,
  };
}

export async function readBoardAttachmentText(
  boardId: string,
  attachmentId: string
): Promise<BoardAttachmentText> {
  const row = getDatabase()
    .prepare<[string, string], { id: string; name: string; mime_type: string }>(
      `SELECT a.id, a.name, a.mime_type
       FROM board_attachments a
       JOIN board_messages m ON m.id = a.post_id
       WHERE a.id = ? AND m.board_id = ?`
    )
    .get(attachmentId, boardId);
  if (!row) throw new NotFoundError("Attachment not found");
  if (row.mime_type !== "text/html" && row.mime_type !== "text/plain")
    throw new ValidationError("Only text and HTML attachments can be read as text.");
  const realPath = path.join(directory(), row.id);
  const info = await stat(realPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw new NotFoundError("Attachment file not found");
    throw error;
  });
  const maxBytes = row.mime_type === "text/html" ? BOARD_HTML_MAX_BYTES : BOARD_TEXT_MAX_BYTES;
  if (!info.isFile() || info.size > maxBytes)
    throw new ValidationError(
      row.mime_type === "text/html"
        ? "HTML artifacts must be 2 MiB or smaller."
        : "Each pasted text must be 2 MiB or smaller."
    );
  const data = await readFile(realPath);
  const content =
    row.mime_type === "text/html" ? validateHtmlAttachment(data) : validateTextAttachment(data);
  return {
    id: row.id,
    name: row.name,
    title: row.mime_type === "text/html" ? extractHtmlTitle(content, row.name) : row.name,
    content,
    sizeBytes: info.size,
  };
}

export interface LoadedBoardTextAttachment {
  id: string;
  name: string;
  content: string;
  sizeBytes: number;
  lineCount: number;
  textKind: PastedTextKind;
}

export async function attachmentTextContents(
  files: BoardAttachment[]
): Promise<LoadedBoardTextAttachment[]> {
  const dir = directory();
  return Promise.all(
    files.filter(isTextAttachment).map(async (file) => {
      const data = await readFile(path.join(dir, file.id));
      const content = validateTextAttachment(data);
      const meta = classifyPastedText(content);
      return {
        id: file.id,
        name: file.name || meta.title,
        content,
        sizeBytes: file.sizeBytes ?? data.length,
        lineCount: file.lineCount ?? meta.lines,
        textKind: isPastedTextKind(file.textKind) ? file.textKind : meta.kind,
      };
    })
  );
}

export async function attachmentImageParts(files: BoardAttachment[]) {
  const dir = directory();
  return Promise.all(
    files
      .filter((file) => file.mimeType.startsWith("image/"))
      .map(async (file) => ({
        type: "image" as const,
        mimeType: file.mimeType,
        data: await readFile(path.join(dir, file.id), "base64"),
      }))
  );
}
