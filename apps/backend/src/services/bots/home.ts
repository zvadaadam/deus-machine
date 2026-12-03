// A bot's home: a workspace of kind `home` on the bot's own folder, where the person talks to it.
// Its folder is a git repository: after each turn of the bot's chats, Deus commits what changed in
// it since the last commit. Two chats writing at once can share a commit: it is a snapshot of the
// folder, not one turn's changes.
import fs from "fs";
import path from "path";
import { uuidv7 } from "@shared/lib/uuid";
import { getWorkspaceDisplayName } from "@shared/lib/workspace-name";
import { runGit } from "@shared/lib/git-process";
import { getDatabase } from "../../lib/database";
import { ConflictError, NotFoundError } from "../../lib/errors";
import type { TurnWatch } from "../agent/chat-turn";
import { invalidate } from "../query-engine";
import { unarchiveWorkspace } from "../workspace-archive.service";
import { insertHomeWorkspace } from "../workspace-lifecycle";
import { botChatIn } from "./seats";
import { botFolder, botsEnabled, botsFolder, listBots, memoryFolder, modelMissing } from "./store";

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

/** The bot's home workspace, whatever its state: a folder never gets a second home. */
const homeOf = (slug: string) =>
  getDatabase()
    .prepare<
      [string],
      { id: string; state: string }
    >("SELECT id, state FROM workspaces WHERE kind = 'home' AND slug = ?")
    .get(slug);

/**
 * The bot's home and its chat: made the first time it is opened (its folder a git repository),
 * restored when it was archived, its chat replaced by the bot's chat rule (`botChatIn`).
 */
export async function openHome(slug: string) {
  if (!botsEnabled()) throw botsOff();
  const bot = listBots().find((each) => each.slug === slug);
  if (!bot) throw new NotFoundError("There is no such bot.");
  const missing = modelMissing(bot);
  if (missing) throw new ConflictError(missing);
  let found = homeOf(slug);
  if (found?.state === "archived") await unarchiveWorkspace(found.id);
  if (!found) await initRepository(slug, bot.name);
  const db = getDatabase();
  const home = db.transaction(() => {
    // Bots may have been turned off, or another open may have made it, meanwhile.
    if (!botsEnabled()) throw botsOff();
    found ??= homeOf(slug);
    const workspaceId = found?.id ?? makeHome(slug, bot.name);
    const chat = botChatIn(db, bot, workspaceId, false);
    return { workspaceId, sessionId: chat.id, made: !found || chat.made };
  })();
  if (home.made) invalidate(["workspaces", "sessions"]);
  return { workspaceId: home.workspaceId, sessionId: home.sessionId };
}

const botsOff = () => new ConflictError("Bots is off. Turn it on in Settings → Experimental.");

/**
 * A home's workspace, under the one hidden "Bots" repository (made with the first home). Any
 * other repository at the bots folder is a project the person keeps, never taken over: only the
 * backing record has a home and no other workspace.
 */
function makeHome(slug: string, name: string) {
  const db = getDatabase();
  const root = botsFolder();
  const found = db
    .prepare<[string], { id: string; backing: number }>(
      `SELECT id, EXISTS (SELECT 1 FROM workspaces w WHERE w.repository_id = r.id AND w.kind = 'home')
         AND NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.repository_id = r.id AND w.kind != 'home')
         AS backing FROM repositories r WHERE root_path = ?`
    )
    .get(root);
  if (found && !found.backing)
    throw new ConflictError(
      "The bots folder is one of your projects, so a bot's home cannot be made there. Remove that project from Deus first."
    );
  const repository = found?.id ?? uuidv7();
  db.prepare(
    `INSERT INTO repositories (id, name, root_path, git_default_branch, sort_order)
     VALUES (?, 'Bots', ?, 'main', -1) ON CONFLICT (id) DO NOTHING`
  ).run(repository, root);
  const workspaceId = uuidv7();
  insertHomeWorkspace({ id: workspaceId, repository_id: repository, slug, title: name });
  return workspaceId;
}

/**
 * The bot's folder as a git repository on `main`, with its notebook, once: before its home opens
 * or its first ask runs, so every change a chat makes is its own commit. In the bot's commit order.
 */
export function initRepository(slug: string, name: string) {
  const next = (chains.get(slug) ?? Promise.resolve()).then(() => makeRepository(slug, name));
  chains.set(
    slug,
    next.catch(() => {})
  );
  return next;
}

async function makeRepository(slug: string, name: string) {
  const cwd = botFolder(slug);
  fs.mkdirSync(memoryFolder(slug), { recursive: true });
  // A first commit cut short (git init done, add or commit failed) is finished, never skipped.
  if (await born(cwd)) return;
  fs.writeFileSync(path.join(memoryFolder(slug), ".gitkeep"), "");
  if (!fs.existsSync(path.join(cwd, ".git"))) await runGit(["init", "-b", "main"], { cwd });
  await commit(cwd, `${name} created`);
}

/** Whether the folder is a repository with its first commit. */
const born = (cwd: string) =>
  fs.existsSync(path.join(cwd, ".git"))
    ? runGit(["rev-parse", "-q", "--verify", "HEAD"], { cwd }).then(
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
  await runGit([...AS_DEUS, "add", "-A"], { cwd });
  if (!(await runGit([...AS_DEUS, "status", "--porcelain"], { cwd })).trim()) return;
  await runGit([...AS_DEUS, "commit", "-q", "-m", message], { cwd });
}

/** Commits run one at a time per bot, in the order the turns ended. */
const chains = new Map<string, Promise<void>>();

/**
 * After each turn of a bot's chats, home or in a workspace, what changed in its folder is
 * committed, and once that is over the bots read is pushed: the turn may have changed BOT.md,
 * committed by Deus or by the bot itself (a `git revert`).
 */
export const homeWatch: TurnWatch = {
  released(sessionId) {
    if (!botsEnabled()) return;
    const chat = getDatabase()
      .prepare<
        [string],
        { slug: string; kind: string; title: string | null; ws: string; git_branch: string | null }
      >(
        `SELECT s.bot_id AS slug, w.kind, w.title, w.slug AS ws, w.git_branch FROM sessions s
         JOIN workspaces w ON w.id = s.workspace_id WHERE s.id = ? AND s.bot_id IS NOT NULL`
      )
      .get(sessionId);
    if (!chat) return;
    const cwd = botFolder(chat.slug);
    const name = listBots().find((bot) => bot.slug === chat.slug)?.name ?? chat.slug;
    const message =
      chat.kind === "home"
        ? `${name} at home`
        : `${name} in ${getWorkspaceDisplayName({ title: chat.title, slug: chat.ws, git_branch: chat.git_branch })}`;
    // Only into a repository with its first commit, which takes the bot as it was made.
    const next = (chains.get(chat.slug) ?? Promise.resolve())
      .then(async () => {
        // Bots may have been turned off while the step waited its turn.
        if (botsEnabled() && (await born(cwd))) await commit(cwd, message);
      })
      .catch((error: unknown) => console.warn(`[Bots] Could not commit ${chat.slug}:`, error))
      .finally(() => invalidate(["bots"]));
    chains.set(chat.slug, next);
  },
  asked() {},
};

/** Tests only: the commits still running. */
export const _commitsDone = () => Promise.all(chains.values());
