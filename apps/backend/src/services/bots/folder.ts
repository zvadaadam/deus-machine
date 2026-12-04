// What Customize shows of one folder in the bots folder: its BOT.md, its notes and its history.
// Read, never written, and bounded, so a large note or change cannot fill a window's socket.
import fs from "fs";
import path from "path";
import { quoted } from "@zvada/agent-server/operator";
import type { BotChange, BotDetail, BotFile } from "@shared/api/bots";
import { runGit } from "@shared/lib/git-process";
import { ConflictError, NotFoundError } from "../../lib/errors";
import { inFolder, ownRepository } from "./commits";
import { botFolder, botsEnabled, memoryFolder, readBots } from "./store";

/** The most of a file shown, notes listed, entries of memory/ looked at, commits listed and patch shown. */
const FILE_BYTES = 16 * 1024;
const NOTES = 50;
const LOOKS = 500;
const COMMITS = 50;
const PATCH_BYTES = 1024 * 1024;

/** A folder the bots read names, a bot or not: no other path is read. Refused in words. */
function folderOf(slug: string) {
  if (!botsEnabled()) throw new ConflictError("Bots is off.");
  const { bots, skipped } = readBots();
  if (![...bots, ...skipped].some((each) => each.slug === slug))
    throw new NotFoundError(`There is no bot folder ${quoted(slug)}.`);
  return botFolder(slug);
}

/** Whether a path, its links followed, is in the bot's own folder: nothing it links to elsewhere is read. */
function inside(root: string, file: string) {
  try {
    const real = fs.realpathSync(file);
    return real === root || real.startsWith(`${root}${path.sep}`);
  } catch {
    return false;
  }
}

/** A file's first bytes and its size; null when it is not a file in the bot's folder that can be read. */
function readStart(root: string, file: string): BotFile | null {
  try {
    // Never opened unless a file: a pipe would wait for a writer.
    if (!inside(root, file) || !fs.statSync(file).isFile()) return null;
    const fd = fs.openSync(file, "r");
    try {
      const { size } = fs.fstatSync(fd);
      const buffer = Buffer.alloc(Math.min(size, FILE_BYTES));
      const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
      const cut = read < size;
      // A cut never ends in half a character.
      const text = new TextDecoder().decode(buffer.subarray(0, read), { stream: cut });
      return { text, size, cut };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** The files in a bot's memory/, by path; hidden ones (its `.gitkeep`) and links passed over. */
function readNotes(root: string, slug: string): Pick<BotDetail, "notes" | "moreNotes"> {
  const memory = memoryFolder(slug);
  // A linked memory/ elsewhere is not walked at all.
  if (!inside(root, memory)) return { notes: [], moreNotes: false };
  const files: string[] = [];
  const folders = [""];
  let looks = 0;
  while (folders.length && looks < LOOKS) {
    const folder = folders.pop()!;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(path.join(memory, folder), { withFileTypes: true });
    } catch {
      // No memory/ yet, or one that cannot be read: no notes there.
    }
    for (const entry of entries) {
      if (++looks > LOOKS) break;
      if (entry.name.startsWith(".")) continue;
      // As git names it, whatever the system's separator.
      const file = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isDirectory()) folders.push(file);
      else if (entry.isFile()) files.push(file);
    }
  }
  files.sort();
  return {
    notes: files.slice(0, NOTES).flatMap((file) => {
      const read = readStart(root, path.join(memory, file));
      return read ? [{ path: file, ...read }] : [];
    }),
    moreNotes: files.length > NOTES || looks > LOOKS || folders.length > 0,
  };
}

/** The folder's own commits, newest first; none before its repository's first. */
async function readHistory(folder: string): Promise<BotChange[]> {
  if (!ownRepository(folder)) return [];
  // Never through a diff program or text filter the folder's own git config names.
  const log = await runGit(
    [
      ...inFolder(folder),
      "-c",
      "core.quotePath=false",
      "log",
      `-${COMMITS}`,
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--numstat",
      "--format=%x1e%H%x1f%at%x1f%s",
    ],
    { cwd: folder }
  ).catch((error: unknown) => {
    // A first commit cut short leaves none yet; `commits.ts` finishes it at the bot's next turn.
    console.warn(`[Bots] Could not read the history of ${folder}:`, error);
    return "";
  });
  return log
    .split("\x1e")
    .slice(1)
    .map((record) => {
      const [head = "", ...rows] = record.split("\n");
      const [hash = "", at = "", message = ""] = head.split("\x1f");
      const change: BotChange = {
        hash,
        at: Number(at) * 1000,
        message,
        files: [],
        added: 0,
        removed: 0,
      };
      for (const row of rows) {
        const [added, removed, ...file] = row.split("\t");
        if (!file.length) continue;
        change.files.push(file.join("\t"));
        // A binary file counts no lines ("-").
        change.added += Number(added) || 0;
        change.removed += Number(removed) || 0;
      }
      return change;
    });
}

/** One folder in the bots folder: its BOT.md, notes and history. */
export async function botDetail(slug: string): Promise<BotDetail> {
  const folder = folderOf(slug);
  // The folder may be a link to a bot kept elsewhere; what is in it may not lead out of it.
  const root = fs.realpathSync(folder);
  return {
    folder,
    file: readStart(root, path.join(folder, "BOT.md")),
    ...readNotes(root, slug),
    history: await readHistory(folder),
  };
}

/** What one commit in a bot's folder changed, as git shows it, up to 1 MB. */
export async function botChange(slug: string, hash: string) {
  const folder = folderOf(slug);
  if (!ownRepository(folder)) throw new NotFoundError("It has no history yet.");
  const patch = await runGit(
    [
      ...inFolder(folder),
      "show",
      "--format=",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      `${hash}^{commit}`,
      "--",
    ],
    { cwd: folder, maxOutputBytes: PATCH_BYTES }
  );
  return { patch };
}
