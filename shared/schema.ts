/**
 * Deus Database Schema — Single source of truth.
 *
 * Imported by backend/src/lib/database.ts.
 * All statements are idempotent (IF NOT EXISTS).
 *
 * Tables: repositories, workspaces, workspace_simulators, sessions, messages, turns, parts, compactions,
 *         bot_asks, coordinator_reports, boards, board_messages, board_workers, board_attachments,
 *         board_message_reactions, paired_devices, assistants, automations, automation_runs,
 *         extension_installations, integration_connections, artifacts, artifact_versions, artifact_comments
 * Indexes: 31
 * Triggers: 11 (2 valid project rows, 4 auto-update updated_at, 2 denormalized message_count + auto-seq, 1 chat number, 2 turn end order)
 *
 * The agent-facing tables (messages, turns, parts, compactions) store the
 * @zvada/agent-server protocol verbatim: `parts.data` is the engine `Part`
 * (lowercase type, epoch-ms times), `parts.type` is the engine part type, and
 * `compactions` is the `session.compaction` entity. No deus dialect.
 */

import { DEFAULT_AGENT_HARNESS } from "./harnesses";

/** Stored beside the canonical database and moved with it during Start Fresh. */
export const BOARD_MEDIA_SUFFIX = ".board-media";
export const ARTIFACTS_DIR_SUFFIX = ".artifacts";
export const ARTIFACT_TEMPLATES_SUFFIX = ".artifact-templates";

/**
 * Schema policy. SCHEMA_SQL is the whole schema, never a migration replay. To
 * add a column, put it in SCHEMA_SQL and, if existing databases should keep
 * working, in ADDITIVE_COLUMNS (nullable or defaulted). Any other difference
 * is a reset: at startup the backend compares the database with SCHEMA_SQL and
 * stops with PRELAUNCH_SCHEMA_RESET_HINT, naming the table and column.
 */
export const PRELAUNCH_SCHEMA_MISMATCH =
  "Database schema is out of date for this pre-launch build.";
export const PRELAUNCH_SCHEMA_RESET_HINT =
  "This database uses an older pre-launch schema. To start fresh and keep your old chats, run `deus start --data-dir /path/to/a/new/folder`. If you run the backend directly, set DATABASE_PATH to a fresh file.";

const workspaceRoleColumn = "TEXT CHECK (role IS NULL OR role = 'coordinator')";

/** Columns ALTERed into an existing database that lacks them (each is in SCHEMA_SQL too). */
export const ADDITIVE_COLUMNS: Record<string, Record<string, string>> = {
  workspaces: {
    role: workspaceRoleColumn,
    started_by: "TEXT",
    first_session_id: "TEXT",
    first_harness: "TEXT",
    archived_by: "TEXT",
  },
  sessions: {
    board_tools: "INTEGER CHECK (board_tools IN (0, 1))",
    gateway_revision: "TEXT",
    subscription_id: "TEXT",
    started_by: "TEXT",
    chat: "INTEGER",
    agent_messages: "INTEGER",
    bot_id: "TEXT",
  },
  turns: { cancelled_by: "TEXT", end_seq: "INTEGER", requested_turn_id: "TEXT" },
  messages: { origin: "TEXT", steer_id: "TEXT" },
  boards: { coordinator_model: "TEXT", worker_models: "TEXT" },
  board_messages: { answer_to: "INTEGER" },
  board_attachments: { size_bytes: "INTEGER", line_count: "INTEGER", text_kind: "TEXT" },
};

// Keep the query and its partial index identical. Markdown can encode @ as
// &commat; or use numeric references anywhere in @you.
export function mentionCandidateSql(body: "body" | "q.body") {
  return `(${body} LIKE '%@you%' OR ${body} LIKE '%&#%' OR ${body} LIKE '%&commat;%')`;
}

export const SCHEMA_SQL = `
  -- Repositories tracked by the app (id = UUID7, embeds created_at). root_path is
  -- optional: a row without one is a project not on this computer, known by its
  -- GitHub git_origin_url, that runs only in the cloud (SQLite allows several NULLs
  -- under UNIQUE).
  CREATE TABLE IF NOT EXISTS repositories (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    root_path TEXT UNIQUE,
    git_default_branch TEXT NOT NULL DEFAULT 'main',
    sort_order INTEGER NOT NULL DEFAULT 0,
    git_origin_url TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Git worktrees tied to repositories (id = UUID7, embeds created_at)
  CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY NOT NULL,
    repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
    slug TEXT NOT NULL,
    title TEXT,
    git_branch TEXT,
    git_target_branch TEXT,
    state TEXT NOT NULL DEFAULT 'initializing',
    status TEXT NOT NULL DEFAULT 'in-progress',
    current_session_id TEXT,
    pr_url TEXT,
    pr_number INTEGER,
    pr_state TEXT,
    pr_is_draft INTEGER NOT NULL DEFAULT 0,
    pr_review_status TEXT,
    pr_has_conflicts INTEGER NOT NULL DEFAULT 0,
    pr_ci_status TEXT,
    pr_checked_at TEXT,
    archive_commit TEXT,
    archived_at TEXT,
    archived_by TEXT,
    setup_status TEXT NOT NULL DEFAULT 'none',
    init_stage TEXT,
    error_message TEXT,
    -- What the tool said when starting failed; error_message is the plain reason.
    error_detail TEXT,
    -- The branch the workspace was started from, so a retry starts from it again.
    git_source_branch TEXT,
    -- Why the fetch was skipped (no_origin) or failed (offline | auth | failed).
    -- NULL when fetched or when the source branch exists only locally.
    init_fetch_issue TEXT,
    kind TEXT NOT NULL DEFAULT 'worktree',
    role ${workspaceRoleColumn},
    provider_workspace_id TEXT,
    last_inline_mint_at INTEGER,
    -- The cloud organization a cloud workspace runs in (NULL for local, or not yet known).
    organization_id TEXT,
    -- Who started it, as the engine's origin (JSON); NULL is the person.
    started_by TEXT,
    -- Its first chat's id, minted when the workspace is created and kept once that chat exists.
    first_session_id TEXT,
    -- The reserved chat's harness survives a failed checkout and retry.
    first_harness TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Added CLI logins and overrides for the computer's implicit logins. The CLIs
  -- own their login folders. A deleted login must leave a chat's choice intact.
  CREATE TABLE IF NOT EXISTS subscriptions (
    id TEXT PRIMARY KEY NOT NULL,
    harness TEXT NOT NULL,
    name TEXT NOT NULL,
    is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS subscriptions_default ON subscriptions(harness) WHERE is_default = 1;

  -- NULL queues deletion in Xcode. Keep the UDID until deletion succeeds
  -- so a crash or a missing toolchain cannot lose track of app data.
  CREATE TABLE IF NOT EXISTS workspace_simulators (
    udid TEXT PRIMARY KEY NOT NULL COLLATE NOCASE,
    workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL
  );

  -- Agent sessions tied to workspaces (id = UUID7, embeds created_at)
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    -- Engine harness id, as named in shared/harnesses.ts.
    agent_harness TEXT NOT NULL DEFAULT '${DEFAULT_AGENT_HARNESS}',
    agent_session_id TEXT,
    -- Whether the agent can message the person. NULL until its first ask.
    agent_messages INTEGER,
    -- Whether this conversation started with its workspace’s board tools.
    board_tools INTEGER CHECK (board_tools IN (0, 1)),
    gateway_revision TEXT,
    subscription_id TEXT,
    provider_session_id TEXT,
    title TEXT,
    status TEXT NOT NULL DEFAULT 'idle',
    message_count INTEGER NOT NULL DEFAULT 0,
    error_message TEXT,
    error_category TEXT,
    last_user_message_at TEXT,
    context_token_count INTEGER NOT NULL DEFAULT 0,
    context_used_percent REAL NOT NULL DEFAULT 0,
    is_hidden INTEGER NOT NULL DEFAULT 0,
    -- Who started it, as the engine's origin (JSON); NULL is the person.
    started_by TEXT,
    -- Its number in its workspace, from 1, in the order chats were made; never reused (trigger).
    chat INTEGER,
    -- The bot whose chat this is (its folder's slug); NULL for an ordinary chat.
    bot_id TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- A chat's turn asked a bot: the bot's turn that answers, and the asking chat's turn that
  -- carried the answers to its agent. A turn asks a bot once.
  CREATE TABLE IF NOT EXISTS bot_asks (
    bot_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    bot_turn_id TEXT NOT NULL,
    asker_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    asker_turn_id TEXT NOT NULL,
    answers_turn_id TEXT,
    -- Why an ask that never ran ended: written by whoever removes its queued send.
    skipped TEXT CHECK (skipped IN ('stopped', 'limited', 'failed')),
    PRIMARY KEY (bot_session_id, bot_turn_id),
    UNIQUE (asker_session_id, asker_turn_id, bot_session_id)
  );

  -- The latest worker outcome for a coordinator, until its delivery is read or dismissed.
  -- Removing the worker's project must not lose the outcome.
  CREATE TABLE IF NOT EXISTS coordinator_reports (
    coordinator_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    worker_id TEXT NOT NULL,
    news TEXT NOT NULL,
    delivery_turn_id TEXT,
    PRIMARY KEY (coordinator_id, worker_id)
  );

  -- A board belongs to its workspace. Its UUID7 carries its creation time.
  CREATE TABLE IF NOT EXISTS boards (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    delivery_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    -- Local picker values, always written. Nullable because SQLite cannot add NOT NULL to a table that exists.
    coordinator_model TEXT,
    worker_models TEXT,
    -- The sequence counter and the newest post on the board.
    last_seq INTEGER NOT NULL DEFAULT 0
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_board_workspace ON boards(workspace_id);

  CREATE TABLE IF NOT EXISTS board_messages (
    -- A person's post id is also the id of the turn that delivers it.
    id TEXT PRIMARY KEY NOT NULL,
    board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    -- Unlike messages.seq (a trigger), savePost assigns seq in its transaction: a root needs it at insert.
    seq INTEGER NOT NULL CHECK (seq > 0),
    thread_seq INTEGER,
    -- Person replies name the question's sequence, or 0 for a comment. Older replies have NULL.
    answer_to INTEGER,
    author_kind TEXT NOT NULL CHECK (author_kind IN ('person', 'bot')),
    about_workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    reply_count INTEGER NOT NULL DEFAULT 0,
    -- On a root, its newest reply or the root itself.
    last_seq INTEGER,
    -- Each person's post keeps the chat it was sent to when the board's recipient changes.
    delivery_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    delivery_refusal TEXT,
    UNIQUE(board_id, seq),
    FOREIGN KEY(board_id, thread_seq) REFERENCES board_messages(board_id, seq),
    CHECK ((thread_seq IS NULL AND last_seq IS NOT NULL AND last_seq >= seq) OR
           (thread_seq IS NOT NULL AND thread_seq < seq AND last_seq IS NULL)),
    CHECK (author_kind = 'person' OR (delivery_session_id IS NULL AND delivery_refusal IS NULL))
  );
  CREATE INDEX IF NOT EXISTS idx_board_replies ON board_messages(board_id, thread_seq, seq);
  CREATE INDEX IF NOT EXISTS idx_board_questions ON board_messages(board_id, COALESCE(thread_seq, seq))
    WHERE author_kind = 'bot' AND ${mentionCandidateSql("body")};
  CREATE UNIQUE INDEX IF NOT EXISTS idx_board_answers ON board_messages(board_id, answer_to) WHERE answer_to > 0;
  CREATE INDEX IF NOT EXISTS idx_board_subjects ON board_messages(board_id, about_workspace_id) WHERE about_workspace_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_board_receipts ON board_messages(delivery_session_id) WHERE delivery_session_id IS NOT NULL;

  -- A worker belongs to the board that started it even before its first update.
  CREATE TABLE IF NOT EXISTS board_workers (
    board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    model TEXT NOT NULL,
    PRIMARY KEY (board_id, workspace_id)
  );

  CREATE TABLE IF NOT EXISTS board_attachments (
    id TEXT PRIMARY KEY NOT NULL,
    post_id TEXT NOT NULL REFERENCES board_messages(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    digest TEXT NOT NULL,
    size_bytes INTEGER,
    line_count INTEGER,
    text_kind TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_board_attachments_post ON board_attachments(post_id);

  CREATE TABLE IF NOT EXISTS board_message_reactions (
    message_id TEXT NOT NULL REFERENCES board_messages(id) ON DELETE CASCADE,
    emoji TEXT NOT NULL,
    author_kind TEXT NOT NULL CHECK (author_kind IN ('person', 'bot')),
    PRIMARY KEY (message_id, emoji, author_kind)
  );

  -- Chat messages within sessions (id = UUID7, embeds created_at; append-only, no updated_at)
  -- seq is a per-session monotonic integer for reliable cursor pagination.
  -- Auto-assigned by trigger — never set manually in INSERT.
  --
  -- One row per engine message.started — INCLUDING the user echo, which is the
  -- source of truth for user rows. Every message renders from its parts.
  -- turn_id groups a turn; parent_tool_call_id nests a subagent's output under
  -- the tool call that spawned it (same spelling as parts.parent_tool_call_id).
  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY NOT NULL,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL DEFAULT 0,
    role TEXT NOT NULL,
    turn_id TEXT,
    model TEXT,
    sent_at TEXT,
    parent_tool_call_id TEXT,
    -- Who sent a user message when not the person, as the engine echoed it (JSON).
    origin TEXT,
    steer_id TEXT
  );

  -- One record per engine turn, including turns with no assistant output.
  -- No message owns these values; replay never moves or adds accounting.
  CREATE TABLE IF NOT EXISTS turns (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL,
    started_at INTEGER,
    ended_at INTEGER,
    execution TEXT,
    provider_credential_source TEXT,
    outcome TEXT,
    tokens TEXT,
    cost REAL,
    -- Who stopped it, as the engine's origin (JSON), when a stop named one.
    cancelled_by TEXT,
    -- The order its chat's turns ended in, from 1 (triggers): a reader's cursor carries it.
    end_seq INTEGER,
    -- Original queued turn id when a retry ran under a fresh engine turn id.
    requested_turn_id TEXT,
    PRIMARY KEY (session_id, turn_id)
  );

  -- Parts: individual content units within a message.
  -- Each engine message.part snapshot → one UPSERT by part id (the engine's
  -- own id). data is the engine Part verbatim; type is its lowercase protocol
  -- type (text | reasoning | tool | image | file).
  CREATE TABLE IF NOT EXISTS parts (
    id TEXT PRIMARY KEY NOT NULL,
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL DEFAULT 0,
    type TEXT NOT NULL,
    data TEXT NOT NULL DEFAULT '{}',
    tool_call_id TEXT,
    tool_name TEXT,
    parent_tool_call_id TEXT
  );

  -- Compactions: the engine's session.compaction entity, an ID-addressed
  -- POSITIONAL marker rendered between the turn it belongs to and its
  -- successor. Upserted by compaction_id as status/summary advance.
  CREATE TABLE IF NOT EXISTS compactions (
    compaction_id TEXT PRIMARY KEY NOT NULL,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL,
    status TEXT NOT NULL,
    trigger TEXT,
    pre_tokens INTEGER,
    post_tokens INTEGER,
    summary TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Paired devices for remote access authentication
  CREATE TABLE IF NOT EXISTS paired_devices (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL DEFAULT 'Unknown Device',
    token_hash TEXT NOT NULL UNIQUE,
    account_id TEXT,
    machine_id TEXT,
    ip_address TEXT,
    user_agent TEXT,
    last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Hosted assistants (ChatGPT, Claude, a CLI agent) that signed in with the
  -- Deus account and reached this computer through Deus Cloud. Not paired
  -- devices: each request carries the account's own sign-in, which this
  -- computer verifies itself (services/assistants/). A first contact is
  -- 'pending' until the person allows it ('read' or 'operate') or denies it
  -- ('denied': kept, and refused at admission, until it is removed). One row
  -- per assistant, account and machine id: what a person allowed under one
  -- account is not allowed under another. name and host are labels only
  -- (Deus Cloud's name for the client and the host its sign-in returns to;
  -- else a readable form of its id, and a URL-shaped id's host). Times are
  -- epoch ms; last_seen_at is written at most once a minute.
  CREATE TABLE IF NOT EXISTS assistants (
    client_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    machine_id TEXT NOT NULL,
    name TEXT NOT NULL,
    host TEXT,
    access TEXT NOT NULL DEFAULT 'pending' CHECK (access IN ('pending', 'read', 'operate', 'denied')),
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    PRIMARY KEY (client_id, account_id, machine_id)
  );

  -- Automations: a prompt the agnt platform runs on a schedule, in a cloud
  -- sandbox, with the Mac open or closed. CLOUD-ONLY and a CACHE: the
  -- platform (agnt Postgres + the Automation Durable Object) is the source
  -- of truth — it schedules, executes, settles and auto-pauses; deus mirrors
  -- summaries through @deus-hq/sdk so the WS query layer stays synchronous.
  -- id = the agnt automation id verbatim. "name" is the DISPLAY name (the
  -- platform's mutable description; the org-unique platform name is a slug
  -- deus derives and never shows). "environment" is the spec's environment
  -- name — the repo link (repo-<slug>-<hash8>); repository_id resolves it to
  -- a local repo and stays NULL when the repo isn't on this machine, so no
  -- FK. workspace_id is the adopted deus row for the held sandbox.
  CREATE TABLE IF NOT EXISTS automations (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    prompt TEXT NOT NULL,
    cron TEXT,
    timezone TEXT,
    environment TEXT NOT NULL,
    repository_id TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    paused_reason TEXT,
    session_policy TEXT NOT NULL DEFAULT 'fresh_session',
    model TEXT,
    thinking_level TEXT,
    next_run_at TEXT,
    last_run_at TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL DEFAULT 'user',
    workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
    -- The cloud organization it was listed under.
    organization_id TEXT,
    synced_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- The platform's run ledger, cached. id = the agnt run id.
  -- provider_session_id is the agnt session id (fresh_session runs derive
  -- sessionId === runId); session_id/workspace_id are the adopted deus rows,
  -- stamped when a run is opened in the app.
  CREATE TABLE IF NOT EXISTS automation_runs (
    id TEXT PRIMARY KEY NOT NULL,
    automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'running',
    trigger TEXT NOT NULL DEFAULT 'cron',
    provider_session_id TEXT,
    session_id TEXT,
    workspace_id TEXT,
    scheduled_at TEXT,
    started_at TEXT,
    completed_at TEXT,
    stop_reason TEXT,
    error_message TEXT,
    cost REAL,
    summary TEXT
  );

  -- Apps, Plugins and Skills (shared/integrations/types.ts). One row per
  -- installed item, account-wide on this computer: every project and
  -- workspace inherits them, so there are no per-workspace rows.
  -- definition: the user's own app/skill (JSON), which is what makes an item
  -- "custom"; catalog items read theirs from the catalog and store none.
  -- explicit = the user installed it directly; an item a
  -- plugin brought in has explicit = 0 and goes when no installed plugin
  -- lists it (which plugins do is derived from the catalog, never stored).
  -- connection_id: the account an app's tools use.
  -- Skills: installed_ref (the commit on disk), status, and error (why the
  -- install or update failed).
  -- Apps: tools (JSON, what its server listed at the last check), checked_at,
  -- and error (what that check could not do).
  CREATE TABLE IF NOT EXISTS extension_installations (
    kind TEXT NOT NULL CHECK (kind IN ('app', 'skill', 'plugin')),
    item_id TEXT NOT NULL,
    definition TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    explicit INTEGER NOT NULL DEFAULT 1,
    connection_id TEXT REFERENCES integration_connections(id) ON DELETE SET NULL,
    installed_ref TEXT,
    status TEXT CHECK (status IS NULL OR status IN ('installing', 'ready', 'error')),
    error TEXT,
    tools TEXT,
    checked_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (kind, item_id)
  );

  -- An app's account. kind says how it is held: 'oauth' (tokens from the MCP
  -- sign-in) and 'secret' (a pasted key, a local server's variables) keep a
  -- vault-sealed credential here (services/integrations/vault.ts) that never
  -- leaves the backend; 'cli' stores nothing (a CLI signed in on this
  -- computer supplies the token at each use); 'managed' is held by Deus Cloud
  -- for deus_account_id, has no credential, and counts only while that Deus
  -- account is the one signed in. last_error is the account's own problem (a
  -- refused refresh, a rejected key). An app uses one account today; the
  -- table keeps one row per account so a second (a second brand, work and
  -- personal) is a row, not a migration. 'removing' is a managed row the
  -- person removed: it belongs to no app any more, and stays until Deus Cloud
  -- has disconnected the account (at once, or when it can next be asked).
  CREATE TABLE IF NOT EXISTS integration_connections (
    id TEXT PRIMARY KEY NOT NULL,
    app_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('oauth', 'secret', 'cli', 'managed')),
    deus_account_id TEXT,
    label TEXT,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'active', 'needs_reauth', 'removing')),
    credential TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    CHECK ((kind = 'managed') = (deus_account_id IS NOT NULL))
  );

  -- Indexes (19)
  CREATE INDEX IF NOT EXISTS idx_workspaces_repository_id ON workspaces(repository_id);
  CREATE INDEX IF NOT EXISTS idx_workspaces_state ON workspaces(state);
  CREATE INDEX IF NOT EXISTS idx_sessions_workspace_id ON sessions(workspace_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);
  -- One open chat per bot per workspace.
  CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_bot ON sessions(bot_id, workspace_id) WHERE bot_id IS NOT NULL AND is_hidden = 0;
  CREATE INDEX IF NOT EXISTS idx_bot_asks_pending ON bot_asks(bot_session_id) WHERE answers_turn_id IS NULL;
  CREATE INDEX IF NOT EXISTS idx_messages_seq ON messages(session_id, seq DESC);
  CREATE INDEX IF NOT EXISTS idx_messages_sent_at ON messages(session_id, sent_at);
  CREATE INDEX IF NOT EXISTS idx_messages_session_role ON messages(session_id, role, id DESC);
  -- Groups message pages by turn and finds turns with no message rows.
  CREATE INDEX IF NOT EXISTS idx_messages_turn_id ON messages(session_id, turn_id, seq DESC);
  CREATE INDEX IF NOT EXISTS idx_messages_steer_id ON messages(session_id, steer_id) WHERE steer_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_turns_requested_turn_id ON turns(session_id, requested_turn_id) WHERE requested_turn_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_messages_parent_tool_call ON messages(parent_tool_call_id);
  CREATE INDEX IF NOT EXISTS idx_parts_message_id ON parts(message_id, seq);
  CREATE INDEX IF NOT EXISTS idx_parts_session_type ON parts(session_id, type);
  CREATE INDEX IF NOT EXISTS idx_parts_tool_call_id ON parts(tool_call_id);
  CREATE INDEX IF NOT EXISTS idx_compactions_session ON compactions(session_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_compactions_turn ON compactions(session_id, turn_id);
  CREATE INDEX IF NOT EXISTS idx_paired_devices_token_hash ON paired_devices(token_hash);
  CREATE INDEX IF NOT EXISTS idx_automations_repository_id ON automations(repository_id);
  -- Run history newest-first (agnt run ids are UUID7 — the PK carries time).
  CREATE INDEX IF NOT EXISTS idx_automation_runs_automation ON automation_runs(automation_id, id DESC);
  CREATE INDEX IF NOT EXISTS idx_integration_connections_app ON integration_connections(app_id);

  -- Triggers also apply to existing databases, without rewriting existing projects.
  CREATE TRIGGER IF NOT EXISTS validate_project_insert BEFORE INSERT ON repositories
    WHEN NEW.name = '' OR NEW.root_path = ''
    BEGIN SELECT RAISE(ABORT, 'A project needs a name and a non-empty folder when local'); END;
  CREATE TRIGGER IF NOT EXISTS validate_project_update BEFORE UPDATE OF name, root_path ON repositories
    WHEN NEW.name = '' OR NEW.root_path = ''
    BEGIN SELECT RAISE(ABORT, 'A project needs a name and a non-empty folder when local'); END;

  -- Published interactive HTML artifacts tied to a workspace (archival-safe snapshots beside DB)
  CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    directory TEXT NOT NULL,
    title TEXT NOT NULL,
    latest_version INTEGER NOT NULL DEFAULT 1,
    embed_aspect TEXT NOT NULL DEFAULT '16:9',
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    UNIQUE(workspace_id, directory)
  );
  CREATE INDEX IF NOT EXISTS idx_artifacts_workspace ON artifacts(workspace_id, updated_at_ms DESC);

  CREATE TABLE IF NOT EXISTS artifact_versions (
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    version INTEGER NOT NULL CHECK (version > 0),
    title TEXT NOT NULL,
    embed_aspect TEXT NOT NULL DEFAULT '16:9',
    digest TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    template_id TEXT,
    template_version INTEGER,
    created_at_ms INTEGER NOT NULL,
    PRIMARY KEY (artifact_id, version)
  );

  CREATE TABLE IF NOT EXISTS artifact_comments (
    id TEXT PRIMARY KEY NOT NULL,
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    version INTEGER NOT NULL CHECK (version > 0),
    number INTEGER NOT NULL CHECK (number > 0),
    comment TEXT,
    mark_json TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_artifact_comments_artifact ON artifact_comments(artifact_id, version, number);

  -- Triggers: auto-update updated_at (4)
  CREATE TRIGGER IF NOT EXISTS update_repositories_updated_at
    AFTER UPDATE ON repositories
    BEGIN UPDATE repositories SET updated_at = datetime('now') WHERE id = NEW.id; END;

  CREATE TRIGGER IF NOT EXISTS update_workspaces_updated_at
    AFTER UPDATE ON workspaces
    BEGIN UPDATE workspaces SET updated_at = datetime('now') WHERE id = NEW.id; END;

  CREATE TRIGGER IF NOT EXISTS update_sessions_updated_at
    AFTER UPDATE ON sessions
    BEGIN UPDATE sessions SET updated_at = datetime('now') WHERE id = NEW.id; END;

  CREATE TRIGGER IF NOT EXISTS update_automations_updated_at
    AFTER UPDATE ON automations
    BEGIN UPDATE automations SET updated_at = datetime('now') WHERE id = NEW.id; END;

  -- Triggers: denormalized message_count + auto-seq on messages (2)
  CREATE TRIGGER IF NOT EXISTS assign_message_seq
    AFTER INSERT ON messages
    BEGIN
      UPDATE messages
        SET seq = (SELECT COALESCE(MAX(m.seq), 0) + 1 FROM messages m WHERE m.session_id = NEW.session_id AND m.id != NEW.id)
        WHERE id = NEW.id;
      UPDATE sessions SET message_count = message_count + 1 WHERE id = NEW.session_id;
    END;

  -- A chat's number in its workspace, in the order made, hidden ones counted
  CREATE TRIGGER IF NOT EXISTS assign_session_chat
    AFTER INSERT ON sessions WHEN NEW.chat IS NULL
    BEGIN
      UPDATE sessions
        SET chat = (SELECT COALESCE(MAX(s.chat), 0) + 1 FROM sessions s WHERE s.workspace_id = NEW.workspace_id AND s.id != NEW.id)
        WHERE id = NEW.id;
    END;

  -- The order a chat's turns ended in, set once when a turn's end is first written
  CREATE TRIGGER IF NOT EXISTS assign_turn_end_seq_on_insert
    AFTER INSERT ON turns WHEN NEW.ended_at IS NOT NULL AND NEW.end_seq IS NULL
    BEGIN
      UPDATE turns SET end_seq = (SELECT COALESCE(MAX(t.end_seq), 0) + 1 FROM turns t WHERE t.session_id = NEW.session_id)
        WHERE session_id = NEW.session_id AND turn_id = NEW.turn_id;
    END;

  CREATE TRIGGER IF NOT EXISTS assign_turn_end_seq_on_end
    AFTER UPDATE OF ended_at ON turns WHEN NEW.ended_at IS NOT NULL AND NEW.end_seq IS NULL
    BEGIN
      UPDATE turns SET end_seq = (SELECT COALESCE(MAX(t.end_seq), 0) + 1 FROM turns t WHERE t.session_id = NEW.session_id)
        WHERE session_id = NEW.session_id AND turn_id = NEW.turn_id;
    END;

  CREATE TRIGGER IF NOT EXISTS dec_session_message_count
    AFTER DELETE ON messages
    BEGIN UPDATE sessions SET message_count = message_count - 1 WHERE id = OLD.session_id; END;
`;

/**
 * Run after SCHEMA_SQL, and SCHEMA_SQL again after it (its updated_at
 * triggers are set aside meanwhile), in the same transaction, before anything
 * can insert:
 * turns that ended before their end order was stored get one, by when they
 * ended; chats from before stored numbers are numbered in the order the app showed
 * their tabs (by id, the creation order), hidden ones included, after any
 * number their workspace already has; and each workspace gets its first
 * chat's id from that same order. A database already done is left as it is.
 */
export const BACKFILL_SQL = `
  -- Not "updated now": the sidebar orders by updated_at. SCHEMA_SQL makes them again after.
  DROP TRIGGER IF EXISTS update_sessions_updated_at;
  DROP TRIGGER IF EXISTS update_workspaces_updated_at;

  UPDATE sessions SET chat = ranked.n FROM (
    SELECT s.id, ROW_NUMBER() OVER (PARTITION BY s.workspace_id ORDER BY s.id) + COALESCE(m.top, 0) AS n
    FROM sessions s LEFT JOIN (SELECT workspace_id, MAX(chat) AS top FROM sessions GROUP BY workspace_id) m
      ON m.workspace_id = s.workspace_id
    WHERE s.chat IS NULL
  ) AS ranked WHERE sessions.id = ranked.id;

  UPDATE turns SET end_seq = ranked.n FROM (
    SELECT t.session_id, t.turn_id,
      ROW_NUMBER() OVER (PARTITION BY t.session_id ORDER BY t.ended_at, t.turn_id) + COALESCE(m.top, 0) AS n
    FROM turns t LEFT JOIN (SELECT session_id, MAX(end_seq) AS top FROM turns GROUP BY session_id) m
      ON m.session_id = t.session_id
    WHERE t.ended_at IS NOT NULL AND t.end_seq IS NULL
  ) AS ranked WHERE turns.session_id = ranked.session_id AND turns.turn_id = ranked.turn_id;

  UPDATE workspaces SET first_session_id = f.id FROM (
    SELECT workspace_id, id FROM (
      SELECT workspace_id, id, ROW_NUMBER() OVER (PARTITION BY workspace_id ORDER BY chat, id) AS r
      FROM sessions
    ) WHERE r = 1
  ) AS f WHERE workspaces.id = f.workspace_id AND workspaces.first_session_id IS NULL;
`;
