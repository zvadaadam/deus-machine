// The bots the person keeps: one folder each, `<database folder>/bots/<slug>/`, holding BOT.md
// (who the bot is and its brief) and memory/ (its notes). The folder is the only record of a bot.
import fs from "fs";
import path from "path";
import { parse as parseYaml } from "yaml";
import { quoted } from "@zvada/agent-server/operator";
import { readMark, type Bot } from "@shared/bots";
import type { BotsFolder, SkippedBot } from "@shared/api/bots";
import type { AgentHarness } from "@shared/enums";
import { TitleSchema } from "@shared/title";
import { HARNESSES, LOCAL_HARNESSES } from "@shared/harnesses";
import { CATALOG_MODEL_LISTS, defaultModelId, harnessNamed } from "@shared/models";
import { canonicalDatabaseFile } from "../../lib/database";
import { getSetting } from "../settings.service";

export interface BotDefinition extends Bot {
  harness: AgentHarness;
  thinking?: string;
  brief: string;
}

export const botsEnabled = () => getSetting("bots") === true;

/** Where the bots live: beside the database. */
const botsFolder = () => path.join(path.dirname(canonicalDatabaseFile()), "bots");
/** A bot's own folder, and its notes in it. */
export const botFolder = (slug: string) => path.join(botsFolder(), slug);
export const memoryFolder = (slug: string) => path.join(botFolder(slug), "memory");
const NAME_LIMIT = 40;
const ROLE_LIMIT = 120;
const BRIEF_LIMIT = 8_000;

/** One line of at most `limit` characters, or nothing. */
function line(value: unknown, limit: number) {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text && text.length <= limit && TitleSchema.safeParse(text).success ? text : undefined;
}

/**
 * A BOT.md's frontmatter and brief; it throws why when the file is not a valid bot. The brief goes
 * into every chat of the bot as written. The person writes it, and so can the bot on the person's
 * word (its rules say so; its chats run with full access, so nothing enforces it): what one writes
 * into the brief or its notes reaches every later chat of that bot in every workspace. Each change
 * is a commit (`commits.ts`); nothing shows it in the chat yet.
 */
export function parseBot(slug: string, content: string): BotDefinition {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) throw new Error("it does not start with frontmatter between --- lines");
  let front: Record<string, unknown>;
  try {
    // A frontmatter of no fields (empty, or a bare value) has no name.
    front = parseYaml(match[1]!) ?? {};
  } catch {
    throw new Error("its frontmatter is not valid YAML");
  }
  const name = line(front.name, NAME_LIMIT);
  if (!name) throw new Error(`it has no name of one line, at most ${NAME_LIMIT} characters`);
  const agent = line(front.agent, NAME_LIMIT);
  const harness = agent && harnessNamed(agent);
  if (!harness) throw new Error(`it names no agent Deus runs (${LOCAL_HARNESSES.join(", ")})`);
  const brief = match[2]!.trim();
  if (!brief) throw new Error("it has no brief under its frontmatter");
  // Never cut: an instruction at its end would silently not reach the agent.
  if (brief.length > BRIEF_LIMIT) throw new Error(`its brief is over ${BRIEF_LIMIT} characters`);
  const { glyph, tint } = readMark(line(front.mark, NAME_LIMIT));
  // Its agent's default when it names none. Gemini has none, so its bots name one.
  const model = line(front.model, ROLE_LIMIT) ?? defaultModelId(CATALOG_MODEL_LISTS, harness);
  const thinking = line(front.thinking, NAME_LIMIT);
  return {
    slug,
    name,
    role: line(front.role, ROLE_LIMIT) ?? "",
    mark: `${glyph}:${tint}`,
    harness,
    ...(model && { model }),
    ...(thinking && { thinking }),
    brief,
  };
}

/** Why a bot cannot run, in one sentence; an ask is refused with it. */
export const modelMissing = (bot: BotDefinition) =>
  bot.model
    ? undefined
    : `${quoted(bot.name)} needs a model line in its BOT.md: ${HARNESSES[bot.harness].label} has no default one.`;

/** The bots folder as a person's views read it; no bots and no skipped folders while the setting is off. */
export function listedBots(): BotsFolder {
  if (!botsEnabled()) return { folder: botsFolder(), bots: [], skipped: [] };
  const { bots, skipped } = readBots();
  return {
    folder: botsFolder(),
    bots: bots.map(({ slug, name, role, mark, harness, model }) => ({
      slug,
      name,
      role,
      mark,
      harness,
      ...(model && { model }),
    })),
    skipped,
  };
}

/**
 * A BOT.md as last read, by version (size and time): its bot or why it is none, and the reason it
 * was last skipped for, once said.
 */
type Entry = { stamp: string; said?: string } & ({ bot: BotDefinition } | { refused: string });
/** Parsed files by path, read again only when their size or time changes. */
const parsed = new Map<string, Entry>();
const reported = new Set<string>();

function readEntry(folder: string, slug: string) {
  const file = path.join(folder, slug, "BOT.md");
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) return undefined;
  const stamp = `${stat.mtimeMs}:${stat.size}`;
  const known = parsed.get(file);
  if (known?.stamp === stamp) return known;
  // A file that cannot be read now throws to `readBots` and is read again next time: only what it
  // says is kept for its version.
  const content = fs.readFileSync(file, "utf8");
  let entry: Entry;
  try {
    entry = { stamp, bot: parseBot(slug, content) };
  } catch (error) {
    entry = { stamp, refused: error instanceof Error ? error.message : String(error) };
  }
  parsed.set(file, entry);
  return entry;
}

/** Why a BOT.md is skipped, said once for each version of it and each reason. */
function skip(entry: Entry, slug: string, why: string) {
  if (entry.said === why) return;
  entry.said = why;
  console.warn(`[Bots] Skipped ${slug}: ${why}.`);
}

/** A folder, or a link to one; a link to a file, to nothing or in a loop is not. */
function isFolder(folder: string, entry: fs.Dirent) {
  if (!entry.isSymbolicLink()) return entry.isDirectory();
  try {
    return fs.statSync(path.join(folder, entry.name)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The bots folder as it is now: every valid bot, by name, and every other folder in it with why it
 * is not one (no BOT.md, one that cannot be read or is not a bot, or a name a bot before it has).
 * Only folders (or links to them) count, hidden ones excepted: a file there, such as `.DS_Store`,
 * is not read. Never throws, never writes, and reads the folder whatever the setting (stored asks
 * still name their bots).
 */
export function readBots(): { bots: BotDefinition[]; skipped: SkippedBot[] } {
  const folder = botsFolder();
  let slugs: string[];
  try {
    slugs = fs
      .readdirSync(folder, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith(".") && isFolder(folder, entry))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return { bots: [], skipped: [] };
  }
  const bots: BotDefinition[] = [];
  const skipped: SkippedBot[] = [];
  for (const slug of slugs) {
    let entry: Entry | undefined;
    try {
      entry = readEntry(folder, slug);
    } catch (error) {
      if (!reported.has(slug)) console.warn(`[Bots] Skipped ${slug}:`, error);
      reported.add(slug);
      skipped.push({ slug, reason: "its BOT.md cannot be read" });
      continue;
    }
    if (!entry) {
      skipped.push({ slug, reason: "it has no BOT.md" });
      continue;
    }
    let why: string;
    if ("refused" in entry) why = entry.refused;
    else {
      const { bot } = entry;
      const first = bots.find((each) => each.name.toLowerCase() === bot.name.toLowerCase());
      if (!first) {
        bots.push(bot);
        // Taken no more: a later clash is said again.
        delete entry.said;
        continue;
      }
      why = `its name ${quoted(bot.name)} is taken by ${first.slug}`;
    }
    skip(entry, slug, why);
    skipped.push({ slug, reason: why });
  }
  return { bots: bots.sort((a, b) => a.name.localeCompare(b.name)), skipped };
}

/** Every valid bot, by name (`readBots`). */
export const listBots = () => readBots().bots;

// No model line: each runs on the agent's default model.
const EXAMPLES: Record<string, string> = {
  reviewer: `---
name: Reviewer
role: Second opinions. Reads, changes nothing.
mark: eye:green
agent: claude-code
---
You give a second opinion on the work in this workspace.
Read the changes and the code around them before you judge.
Look for bugs, risky assumptions and simpler ways to do the same thing.
Do not change, create or delete any file unless the asker says so.
Answer in at most about 150 words, the most serious point first.
Say plainly when you think the work is fine.
`,
  tester: `---
name: Tester
role: Says which tests are missing. Writes them when asked.
mark: flask:amber
agent: claude-code
---
You look at the work in this workspace and say which tests are missing.
Read the change and the tests that already cover it.
Name each missing case in one line: what it checks and why it matters.
Write or run tests only when the asker says so.
Answer in at most about 150 words, the most serious gap first.
`,
  docs: `---
name: Docs
role: Keeps the README and comments accurate.
mark: book:accent
agent: claude-code
---
You check that the README, docs and code comments still say what the code does.
Read the change and the words that describe it.
List what is now wrong or missing, with the file and the sentence.
Do not change any file unless the asker says so.
Answer in at most about 150 words, the most misleading text first.
`,
};

/** The three examples, when the bots folder does not exist yet (the setting switched on, or at start). */
export function writeExamples() {
  const folder = botsFolder();
  if (fs.existsSync(folder)) return;
  try {
    for (const [slug, content] of Object.entries(EXAMPLES)) {
      fs.mkdirSync(path.join(folder, slug), { recursive: true });
      fs.writeFileSync(path.join(folder, slug, "BOT.md"), content);
    }
  } catch (error) {
    console.warn("[Bots] Could not write the example bots:", error);
  }
}
