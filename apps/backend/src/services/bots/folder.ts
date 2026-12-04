// What Customize shows of one folder in the bots folder: its BOT.md, its notes and its history.
// Read, never written, and bounded, so a large note or change cannot fill a window's socket.
import fs from "fs";
import path from "path";
import { quoted } from "@zvada/agent-server/operator";
import type { BotChange, BotDetail, BotFile } from "@shared/api/bots";
import { runGit } from "@shared/lib/git-process";
import { ConflictError, NotFoundError } from "../../lib/errors";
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

/** A file's first bytes and its size; null when it is not a file that can be read. */
function readStart(file: string): BotFile | null {
  try {
    // Never opened unless a file: a pipe would wait for a writer.
    if (!fs.statSync(file).isFile()) return null;
    const fd = fs.openSync(file, "r");
    try {
      const { size } = fs.fstatSync(fd);
      const buffer = Buffer.alloc(Math.min(size, FILE_BYTES));
      const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
      return { text: buffer.toString("utf8", 0, read), size };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** The files in a bot's memory/, by path; hidden ones (its `.gitkeep`) and links passed over. */
function readNotes(slug: string): Pick<BotDetail, "notes" | "moreNotes"> {
  const root = memoryFolder(slug);
  const files: string[] = [];
  const folders = [""];
  let looks = 0;
  while (folders.length && looks < LOOKS) {
    const folder = folders.pop()!;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(path.join(root, folder), { withFileTypes: true });
    } catch {
      // No memory/ yet, or one that cannot be read: no notes there.
    }
    for (const entry of entries) {
      if (++looks > LOOKS) break;
      if (entry.name.startsWith(".")) continue;
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) folders.push(file);
      else if (entry.isFile()) files.push(file);
    }
  }
  files.sort();
  return {
    notes: files.slice(0, NOTES).flatMap((file) => {
      const read = readStart(path.join(root, file));
      return read ? [{ path: file, ...read }] : [];
    }),
    moreNotes: files.length > NOTES || looks > LOOKS || folders.length > 0,
  };
}

/** The folder's own commits, newest first; none before its repository's first. */
async function readHistory(folder: string): Promise<BotChange[]> {
  // Only its own repository: in a checkout's .deus-dev, git would otherwise read Deus's.
  if (!fs.existsSync(path.join(folder, ".git"))) return [];
  const log = await runGit(
    [
      "-c",
      "core.quotePath=false",
      "log",
      `-${COMMITS}`,
      "--no-renames",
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
  return {
    folder,
    file: readStart(path.join(folder, "BOT.md")),
    ...readNotes(slug),
    history: await readHistory(folder),
  };
}

/** What one commit in a bot's folder changed, as git shows it, up to 1 MB. */
export async function botChange(slug: string, hash: string) {
  const folder = folderOf(slug);
  if (!fs.existsSync(path.join(folder, ".git"))) throw new NotFoundError("It has no history yet.");
  // Never through a diff program or filter the folder's own git config names.
  const patch = await runGit(
    [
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
