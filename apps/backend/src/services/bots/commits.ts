// A bot's folder history: the folder is a git repository from the bot's first ask, and after each
// turn of the bot's chats Deus commits what changed in it since the last commit. Two chats writing
// at once can share a commit: it is a snapshot of the folder, not one turn's changes.
import fs from "fs";
import path from "path";
import { getWorkspaceDisplayName } from "@shared/lib/workspace-name";
import { runGit } from "@shared/lib/git-process";
import { getDatabase } from "../../lib/database";
import type { TurnWatch } from "../agent/chat-turn";
import { invalidate } from "../query-engine";
import { botFolder, botsEnabled, listBots, memoryFolder } from "./store";

// Deus's staging and commits in a bot's folder are its own: never the person's identity, signing
// or hooks (global, template or the repository's own). A large file a bot writes is committed like
// any other; nothing limits it.
const AS_DEUS = [
  "-c",
  "user.name=Deus",
  "-c",
  "user.email=bots@deus.invalid",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "core.hooksPath=/dev/null",
];
const STALE_LOCK_MS = 60_000;

/**
 * Git in a bot's folder and its own repository only. Without these, git looks above a folder whose
 * `.git` is not a repository and uses one around it: Deus's own checkout around a dev `.deus-dev`.
 */
export const inFolder = (cwd: string) => ["--git-dir", path.join(cwd, ".git"), "--work-tree", cwd];

/**
 * Whether a bot's folder keeps a repository of its own: a `.git` folder, never a link or a file
 * naming another repository, whose index and refs a commit here would change.
 */
export const ownRepository = (cwd: string) =>
  fs.lstatSync(path.join(cwd, ".git"), { throwIfNoEntry: false })?.isDirectory() === true;

/**
 * The bot's folder as a git repository on `main`, with its notes, once: before its chat first runs,
 * so every change a chat makes is its own commit. In the bot's commit order. A failure is warned,
 * never thrown: what the bot's chat writes then has no commit of its own.
 */
export function initRepository(slug: string, name: string) {
  const next = (chains.get(slug) ?? Promise.resolve())
    .then(() => makeRepository(slug, name))
    .catch((error: unknown) => console.warn(`[Bots] No repository for ${slug}:`, error));
  chains.set(slug, next);
  return next;
}

async function makeRepository(slug: string, name: string) {
  const cwd = botFolder(slug);
  fs.mkdirSync(memoryFolder(slug), { recursive: true });
  // A first commit cut short (git init cut short, or add or commit failed) is finished, never
  // skipped: init again is safe.
  if (await born(cwd)) return;
  if (fs.lstatSync(path.join(cwd, ".git"), { throwIfNoEntry: false }) && !ownRepository(cwd))
    throw new Error("its .git names another repository");
  fs.writeFileSync(path.join(memoryFolder(slug), ".gitkeep"), "");
  await runGit(["init", "-b", "main"], { cwd });
  await commit(cwd, `${name} created`);
}

/** Whether the folder is a repository with its first commit. */
const born = (cwd: string) =>
  ownRepository(cwd)
    ? runGit([...inFolder(cwd), "rev-parse", "-q", "--verify", "HEAD"], { cwd }).then(
        () => true,
        () => false
      )
    : Promise.resolve(false);

/** One commit of everything in the folder, when anything changed. */
async function commit(cwd: string, message: string) {
  // A git cut short (a timeout stops its group) leaves its lock, which would refuse every commit.
  const lock = path.join(cwd, ".git", "index.lock");
  const stat = fs.statSync(lock, { throwIfNoEntry: false });
  if (stat && Date.now() - stat.mtimeMs > STALE_LOCK_MS) {
    console.warn(`[Bots] Removed a stale git lock in ${cwd}`);
    fs.rmSync(lock, { force: true });
  }
  const git = [...AS_DEUS, ...inFolder(cwd)];
  await runGit([...git, "add", "-A"], { cwd });
  if (!(await runGit([...git, "status", "--porcelain"], { cwd })).trim()) return;
  await runGit([...git, "commit", "-q", "-m", message], { cwd });
}

/** Commits run one at a time per bot, in the order the turns ended. */
const chains = new Map<string, Promise<void>>();

/**
 * After each turn of a bot's chats, what changed in its folder is committed, and once that is over the bots read is pushed: the turn may have changed BOT.md,
 * committed by Deus or by the bot itself (a `git revert`).
 */
export const commitWatch: TurnWatch = {
  released(sessionId) {
    if (!botsEnabled()) return;
    const chat = getDatabase()
      .prepare<
        [string],
        { slug: string; title: string | null; ws: string; git_branch: string | null }
      >(
        `SELECT s.bot_id AS slug, w.title, w.slug AS ws, w.git_branch FROM sessions s
         JOIN workspaces w ON w.id = s.workspace_id WHERE s.id = ? AND s.bot_id IS NOT NULL`
      )
      .get(sessionId);
    if (!chat) return;
    const cwd = botFolder(chat.slug);
    const name = listBots().find((bot) => bot.slug === chat.slug)?.name ?? chat.slug;
    const message = `${name} in ${getWorkspaceDisplayName({ title: chat.title, slug: chat.ws, git_branch: chat.git_branch })}`;
    // Only into a repository with its first commit, which takes the bot as it was made.
    const next = (chains.get(chat.slug) ?? Promise.resolve())
      .then(async () => {
        // Bots may have been turned off while the step waited its turn, or while it read the folder.
        if ((await born(cwd)) && botsEnabled()) await commit(cwd, message);
      })
      .catch((error: unknown) => console.warn(`[Bots] Could not commit ${chat.slug}:`, error))
      .finally(() => invalidate(["bots"]));
    chains.set(chat.slug, next);
  },
  asked() {},
};

/** Tests only: the commits still running. */
export const _commitsDone = () => Promise.all(chains.values());
