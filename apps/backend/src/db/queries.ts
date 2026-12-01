/**
 * Typed query functions — centralized DB reads for all route handlers.
 *
 * Every `as` cast lives here (once per query), not in routes.
 * Route handlers call these functions instead of inline SQL.
 */
import type Database from "better-sqlite3";
import { uuidv7 } from "@shared/lib/uuid";
import { DEFAULT_AGENT_HARNESS } from "@shared/harnesses";
import { toTitle } from "@shared/title";
import type { ArchivedWorkspace, WorkspaceChat } from "@shared/types/workspace";
import {
  ReportedOriginSchema,
  decodePart,
  type Origin,
  type ReportedOrigin,
} from "@zvada/agent-server/protocol";
import type { Part, UnknownPart } from "@shared/protocol-types";
import type {
  RepositoryRow,
  RepositoryWithCountsRow,
  WorkspaceRow,
  WorkspaceWithDetailsRow,
  SessionRow,
  SessionWithDetailsRow,
  MessageRow,
  MessageRowWithParts,
  PartRow,
  CompactionRow,
} from "./types";

// ─── Workspace Queries ───────────────────────────────────────

/** The list's CASE skips the chat lookup when any of the first three checks fails. */
export const START_RECOVERABLE = (table: "w" | "workspaces") =>
  `${table}.state = 'error' AND ${table}.current_session_id IS NULL AND ${table}.provider_workspace_id IS NULL
   AND NOT EXISTS (SELECT 1 FROM sessions WHERE workspace_id = ${table}.id)`;

const START_RECOVERABLE_COLUMN = `CASE WHEN ${START_RECOVERABLE("w")} THEN 1 ELSE 0 END AS start_recoverable`;

type WorkspaceResult = Omit<WorkspaceWithDetailsRow, "start_recoverable"> & {
  start_recoverable: 0 | 1;
};

function readWorkspaceRow(row: WorkspaceResult): WorkspaceWithDetailsRow {
  return { ...row, start_recoverable: Boolean(row.start_recoverable) };
}

function withWorkspaceChats(db: Database.Database, rows: WorkspaceResult[]) {
  if (!rows.length) return [];
  const byWorkspace = new Map<string, WorkspaceChat[]>(rows.map(({ id }) => [id, []]));
  const chats = db
    .prepare<[string], WorkspaceChat & { workspace_id: string }>(
      `SELECT workspace_id, id, status, error_category, last_user_message_at FROM sessions
     WHERE is_hidden = 0 AND workspace_id IN (SELECT value FROM json_each(?)) ORDER BY id`
    )
    .all(JSON.stringify([...byWorkspace.keys()]));
  for (const { workspace_id, ...chat } of chats) byWorkspace.get(workspace_id)!.push(chat);
  return rows.map((row) => ({ ...readWorkspaceRow(row), chats: byWorkspace.get(row.id)! }));
}

/**
 * Canonical workspace + repo + session column list and JOIN.
 * Single source of truth — reused by list, get-by-id, and by-repo queries
 * (by-repo appends repo_sort_order). Add new workspace columns HERE only.
 */
const WORKSPACE_ROW_COLUMNS = `
    w.id, w.repository_id, w.slug, w.title, w.git_branch,
    w.git_target_branch, w.role, w.kind, w.provider_workspace_id, w.organization_id,
    w.state, w.status, w.current_session_id,
    ${START_RECOVERABLE_COLUMN},
    w.pr_url, w.pr_number,
    w.pr_state, w.pr_is_draft, w.pr_review_status, w.pr_has_conflicts, w.pr_ci_status, w.pr_checked_at,
    w.setup_status, w.error_message, w.error_detail, w.init_stage, w.init_fetch_issue,
    w.updated_at,
    r.name as repo_name, r.root_path, r.git_default_branch, r.git_origin_url,
    s.status as session_status,
    s.last_user_message_at as latest_message_sent_at,
    w.first_session_id,
    fs.status as first_session_status,
    fs.last_user_message_at as first_session_last_message_at`;

const WORKSPACE_JOINS = `
  FROM workspaces w
  LEFT JOIN repositories r ON w.repository_id = r.id
  LEFT JOIN sessions s ON w.current_session_id = s.id
  LEFT JOIN sessions fs ON w.first_session_id = fs.id
`;

const GROUPED_WORKSPACE_SELECT = `
  SELECT ${WORKSPACE_ROW_COLUMNS}, r.sort_order AS repo_sort_order
  ${WORKSPACE_JOINS}`;

export function getWorkspacesByRepo(
  db: Database.Database,
  state?: string
): WorkspaceWithDetailsRow[] {
  // Support comma-separated states (e.g. "ready,initializing")
  let stateFilter = "";
  let stateParams: string[] = [];
  if (state) {
    const states = state.split(",").map((s) => s.trim());
    stateFilter = `WHERE w.state IN (${states.map(() => "?").join(",")})`;
    stateParams = states;
  }
  const sql = `${GROUPED_WORKSPACE_SELECT} ${stateFilter} ORDER BY r.sort_order, r.name, w.updated_at DESC`;
  return withWorkspaceChats(db, db.prepare<string[], WorkspaceResult>(sql).all(...stateParams));
}

export function getArchivedWorkspaces(
  db: Database.Database,
  repositoryId: string
): ArchivedWorkspace[] {
  const rows = db
    .prepare(
      `SELECT id, slug, title, git_branch, kind, organization_id,
              COALESCE(archived_at, updated_at) AS archived_at, archived_by
       FROM workspaces WHERE repository_id = ? AND state = 'archived'
       ORDER BY archived_at DESC, id DESC`
    )
    .all(repositoryId) as (Omit<ArchivedWorkspace, "archived_by"> & {
    archived_by: string | null;
  })[];
  return rows.map((row) => ({ ...row, archived_by: readOrigin(row.archived_by) }));
}

export function getWorkspaceById(
  db: Database.Database,
  id: string
): WorkspaceWithDetailsRow | undefined {
  const row = db
    .prepare<[string], WorkspaceResult>(
      `SELECT ${WORKSPACE_ROW_COLUMNS}
       ${WORKSPACE_JOINS}
       WHERE w.id = ?`
    )
    .get(id);
  return row && withWorkspaceChats(db, [row])[0];
}

/** Load the workspace and its repository without joining the current chat. */
export function getWorkspaceForMiddleware(
  db: Database.Database,
  id: string
): WorkspaceWithDetailsRow | undefined {
  const row = db
    .prepare<[string], WorkspaceResult>(
      `
    SELECT w.*, ${START_RECOVERABLE_COLUMN},
      r.root_path, r.git_default_branch, r.git_origin_url, r.name as repo_name
    FROM workspaces w
    LEFT JOIN repositories r ON w.repository_id = r.id
    WHERE w.id = ?
  `
    )
    .get(id);
  return row && readWorkspaceRow(row);
}

export function getWorkspaceRaw(db: Database.Database, id: string): WorkspaceRow | undefined {
  return db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as WorkspaceRow | undefined;
}

/** The workspaces that own the changed chats, including a chat that was just put away. */
export function getWorkspacesBySessionIds(db: Database.Database, sessionIds: string[]) {
  const rows = db
    .prepare<[string], WorkspaceResult>(
      `${GROUPED_WORKSPACE_SELECT} WHERE w.id IN (
       SELECT workspace_id FROM sessions WHERE id IN (SELECT value FROM json_each(?))
     )`
    )
    .all(JSON.stringify(sessionIds));
  return withWorkspaceChats(db, rows);
}

// ─── Session Queries ─────────────────────────────────────────

export function selectChat(db: Database.Database, workspaceId: string, sessionId: string): boolean {
  return (
    db
      .prepare(
        "UPDATE workspaces SET current_session_id = ? WHERE id = ? AND current_session_id IS NOT ?"
      )
      .run(sessionId, workspaceId, sessionId).changes > 0
  );
}

/** Insert the chat and, when requested, select it in the caller's transaction. */
export function createChat(
  db: Database.Database,
  workspaceId: string,
  options: {
    id?: string | null;
    harness?: string;
    providerSessionId?: string;
    startedBy?: string | null;
    select?: boolean;
  }
): string {
  const { harness = DEFAULT_AGENT_HARNESS, providerSessionId = null, startedBy = null } = options;
  const id = options.id ?? uuidv7();
  db.prepare(
    `INSERT INTO sessions (id, workspace_id, agent_harness, provider_session_id, started_by)
     VALUES (?, ?, ?, ?, ?)`
  ).run(id, workspaceId, harness, providerSessionId, startedBy);
  if (options.select) selectChat(db, workspaceId, id);
  return id;
}

/** Put a chat away; its workspace's current chat becomes its newest visible one, by its number. */
export function hideChat(db: Database.Database, sessionId: string) {
  db.prepare("UPDATE sessions SET is_hidden = 1 WHERE id = ?").run(sessionId);
  db.prepare(
    `UPDATE workspaces SET current_session_id = (
       SELECT id FROM sessions WHERE workspace_id = workspaces.id AND is_hidden = 0 ORDER BY chat DESC, id DESC LIMIT 1)
     WHERE current_session_id = ?`
  ).run(sessionId);
}

export function rename(
  db: Database.Database,
  table: "sessions" | "workspaces",
  id: string,
  title: string
) {
  const update =
    table === "sessions"
      ? db.prepare("UPDATE sessions SET title = ? WHERE id = ?")
      : db.prepare("UPDATE workspaces SET title = ? WHERE id = ?");
  update.run(title, id);
}

/** A start title belongs to the workspace only for its first chat. */
export function setInitialTitles(
  db: Database.Database,
  sessionId: string,
  text: string,
  source: "start" | "summary"
) {
  const title = toTitle(text);
  if (!title) return;
  db.transaction(() => {
    db.prepare("UPDATE sessions SET title = ? WHERE id = ? AND title IS NULL").run(
      title,
      sessionId
    );
    db.prepare(
      `UPDATE workspaces SET title = @title WHERE id = (SELECT workspace_id FROM sessions WHERE id = @sessionId)
       AND title IS NULL AND (@source = 'summary' OR first_session_id = @sessionId)`
    ).run({ title, sessionId, source });
  })();
}

/** Read SQLite flags as booleans. A chat whose agent hasn't asked about messages reads false. */
function coerceSessionBooleans<T extends SessionRow>(row: T): T {
  return { ...row, is_hidden: Boolean(row.is_hidden), agent_messages: Boolean(row.agent_messages) };
}

/**
 * Session query — uses denormalized message_count column
 * instead of COUNT(m.id) JOIN, eliminating expensive aggregation.
 */
// Two workspace joins with distinct meanings: `current_ws` is the workspace this
// session is the CURRENT session of (its slug/state surface only for the active
// session); `owner_ws` is the workspace this session belongs to (always present —
// the source of `workspace_kind`, which drives the direct render lane).
const SESSION_DETAILS_SELECT = `
  SELECT s.*, current_ws.slug, current_ws.state as workspace_state, owner_ws.kind as workspace_kind
  FROM sessions s
  LEFT JOIN workspaces current_ws ON s.id = current_ws.current_session_id
  LEFT JOIN workspaces owner_ws ON owner_ws.id = s.workspace_id
`;

export function getSessionById(
  db: Database.Database,
  id: string
): SessionWithDetailsRow | undefined {
  const row = db
    .prepare(
      `
    ${SESSION_DETAILS_SELECT}
    WHERE s.id = ?
  `
    )
    .get(id) as SessionWithDetailsRow | undefined;
  return row ? coerceSessionBooleans(row) : undefined;
}

export function getSessionRaw(db: Database.Database, id: string): SessionRow | undefined {
  const row = db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow | undefined;
  return row ? coerceSessionBooleans(row) : undefined;
}

/** A workspace's chats, archived ones (`is_hidden`) left out, ordered by creation (UUID7 is chronological). */
export function getSessionsByWorkspaceId(db: Database.Database, workspaceId: string): SessionRow[] {
  const rows = db
    .prepare(
      `SELECT s.*, w.kind AS workspace_kind FROM sessions s JOIN workspaces w ON w.id = s.workspace_id
       WHERE s.workspace_id = ? AND s.is_hidden = 0 ORDER BY s.id ASC`
    )
    .all(workspaceId) as SessionRow[];
  return rows.map(coerceSessionBooleans);
}

// ─── Message Queries ─────────────────────────────────────────

/**
 * Fetch paginated messages for a session.
 * Uses seq (per-session monotonic integer) as cursor — no collisions,
 * no NULLs, integer comparison. sent_at had 15K+ collisions in production.
 */
export function getMessages(
  db: Database.Database,
  sessionId: string,
  opts: { limit: number; before?: number; after?: number }
): MessageRow[] {
  if (opts.before) {
    // Load older: fetch N messages before seq, then re-sort ascending
    return db
      .prepare(
        `
      SELECT * FROM (
        SELECT * FROM messages
        WHERE session_id = ? AND seq < ?
        ORDER BY seq DESC
        LIMIT ?
      ) sub ORDER BY seq ASC
    `
      )
      .all(sessionId, opts.before, opts.limit) as MessageRow[];
  }

  if (opts.after !== undefined) {
    // Load newer: fetch N messages after seq, already in ascending order
    return db
      .prepare(
        `
      SELECT * FROM messages
      WHERE session_id = ? AND seq > ?
      ORDER BY seq ASC
      LIMIT ?
    `
      )
      .all(sessionId, opts.after, opts.limit) as MessageRow[];
  }

  // Default: load latest N messages (DESC then re-wrap ASC)
  return db
    .prepare(
      `
    SELECT * FROM (
      SELECT * FROM messages
      WHERE session_id = ?
      ORDER BY seq DESC
      LIMIT ?
    ) sub ORDER BY seq ASC
  `
    )
    .all(sessionId, opts.limit) as MessageRow[];
}

export function hasOlderMessages(db: Database.Database, sessionId: string, seq: number): boolean {
  return !!db
    .prepare("SELECT 1 FROM messages WHERE session_id = ? AND seq < ? LIMIT 1")
    .get(sessionId, seq);
}

// ─── Parts Queries ──────────────────────────────────────────

/**
 * Batch-fetch parts for a set of message IDs.
 * Returns all parts ordered by message_id, seq (for stable ordering).
 * Uses SQLite's IN clause — safe for typical message page sizes (50-500).
 */
export function getPartsByMessageIds(db: Database.Database, messageIds: string[]): PartRow[] {
  if (messageIds.length === 0) return [];
  const placeholders = messageIds.map(() => "?").join(",");
  return db
    .prepare(`SELECT * FROM parts WHERE message_id IN (${placeholders}) ORDER BY message_id, seq`)
    .all(...messageIds) as PartRow[];
}

/**
 * One stored `parts.data` payload → the runtime shape.
 *
 * The column holds the WIRE part (`persistPart` stores an unknown part's own
 * payload, not the `UnknownPart` wrapper the writing build decoded it into), so
 * the decode belongs HERE rather than being inherited from whoever wrote the
 * row. That is what makes the round trip honest in both directions: a type this
 * build still cannot read is re-wrapped into an `UnknownPart` with `raw`
 * intact — which is what every `"raw" in part` consumer narrows on — and a type
 * a LATER build learns is decoded properly out of rows an older one wrote.
 *
 * A decode failure is not a reason to lose the row. Parts carry no ordering
 * field, position IS the array index, so dropping one silently reorders
 * everything after it. Fall back to the parsed value — exactly what this read
 * path returned before it decoded anything.
 */
function decodeStoredPart(row: PartRow): Part | UnknownPart | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.data);
  } catch {
    console.error(`[attachParts] Failed to parse part ${row.id}:`, row.data?.slice(0, 100));
    return undefined;
  }
  try {
    return decodePart(parsed);
  } catch (error) {
    console.warn(`[attachParts] Part ${row.id} (${row.type}) did not decode:`, error);
    return parsed as Part;
  }
}

/**
 * Enrich message rows with the engine `Part` snapshots from the parts table.
 * Decodes the JSON `data` field once here so the frontend never sees PartRow.
 * Messages with no parts get an empty array.
 *
 * Parts carry NO ordering field of their own (position is the event's
 * knowledge, stored as `parts.seq`) — the array order IS the order, and the
 * query above already sorts by it.
 */
/** A stored origin, read back; one that does not parse is none (the person). */
function readOrigin(stored: string | null): ReportedOrigin | null {
  if (!stored) return null;
  try {
    const parsed = ReportedOriginSchema.safeParse(JSON.parse(stored));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function sameOrigin(a: Origin | undefined, b: Origin) {
  if (a?.kind === "session") return b.kind === "session" && a.sessionId === b.sessionId;
  if (a?.kind === "assistant") return b.kind === "assistant" && a.id === b.id;
  return b.kind === "person";
}

export function encodeOrigin(origin?: Origin | null): string | null {
  return origin && origin.kind !== "person" ? JSON.stringify(origin) : null;
}

export function attachParts(db: Database.Database, messages: MessageRow[]): MessageRowWithParts[] {
  if (messages.length === 0) return [];

  const messageIds = messages.map((m) => m.id);
  const allParts = getPartsByMessageIds(db, messageIds);

  // Decode and group by message_id
  const partsByMessageId = new Map<string, Array<Part | UnknownPart>>();
  for (const row of allParts) {
    const part = decodeStoredPart(row);
    if (!part) continue;
    const existing = partsByMessageId.get(row.message_id);
    if (existing) {
      existing.push(part);
    } else {
      partsByMessageId.set(row.message_id, [part]);
    }
  }

  return messages.map((msg) => ({
    ...msg,
    origin: readOrigin(msg.origin),
    parts: partsByMessageId.get(msg.id) ?? [],
  }));
}

/**
 * Every compaction marker for a session, oldest first. Bounded by the number
 * of compactions in one conversation (single digits), so no pagination —
 * it ships alongside the message page and the UI places each marker by its
 * turn.
 */
export function getCompactions(db: Database.Database, sessionId: string): CompactionRow[] {
  return db
    .prepare("SELECT * FROM compactions WHERE session_id = ? ORDER BY created_at ASC")
    .all(sessionId) as CompactionRow[];
}

// ─── Repository Queries ─────────────────────────────────────

/**
 * A project the person keeps, over a `repositories r` row: not the hidden repository that holds
 * the bots' homes (Experimental: Bots), which is known only by having a home. Every project list
 * is built with it.
 */
export const IS_PROJECT =
  "NOT EXISTS (SELECT 1 FROM workspaces home WHERE home.repository_id = r.id AND home.kind = 'home')";

/** The bots' homes (Experimental: Bots): the session tools list none but to a home's own chat. */
export const homeWorkspaceIds = (db: Database.Database) =>
  new Set(
    db
      .prepare<[], { id: string }>("SELECT id FROM workspaces WHERE kind = 'home'")
      .all()
      .map((row) => row.id)
  );

/** Each bot home's chat by its id, named "<Bot>'s home" (its chat carries the bot's name). */
export const homeChatNames = (db: Database.Database) =>
  new Map(
    db
      .prepare<[], { id: string; title: string | null }>(
        `SELECT s.id, s.title FROM sessions s JOIN workspaces w ON w.id = s.workspace_id
         WHERE w.kind = 'home'`
      )
      .all()
      .map((row) => [row.id, `${row.title ?? "A bot"}'s home`])
  );

export function getRepositoryRows(db: Database.Database): RepositoryRow[] {
  return db
    .prepare<
      [],
      RepositoryRow
    >(`SELECT * FROM repositories r WHERE ${IS_PROJECT} ORDER BY sort_order, name`)
    .all();
}

export function getAllRepositories(db: Database.Database): RepositoryWithCountsRow[] {
  return db
    .prepare(
      `
    SELECT r.*,
           COUNT(CASE WHEN w.kind = 'cloud' THEN 1 END) as cloud_count,
           COUNT(CASE WHEN w.state = 'archived' THEN 1 END) as archived_count,
           COUNT(w.id) as total_count
    FROM repositories r
    LEFT JOIN workspaces w ON w.repository_id = r.id
    WHERE ${IS_PROJECT}
    GROUP BY r.id
    ORDER BY r.sort_order, r.name
  `
    )
    .all() as RepositoryWithCountsRow[];
}

export function getRepositoryById(db: Database.Database, id: string): RepositoryRow | undefined {
  return db.prepare("SELECT * FROM repositories WHERE id = ?").get(id) as RepositoryRow | undefined;
}

export function getRepositoryByRootPath(
  db: Database.Database,
  rootPath: string
): RepositoryRow | undefined {
  return db.prepare("SELECT * FROM repositories WHERE root_path = ?").get(rootPath) as
    | RepositoryRow
    | undefined;
}

export function getMaxRepositorySortOrder(db: Database.Database): number {
  const row = db.prepare("SELECT MAX(sort_order) as max FROM repositories").get() as {
    max: number | null;
  };
  return row?.max ?? 0;
}
