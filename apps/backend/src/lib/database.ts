import type BetterSqlite3 from "better-sqlite3";
import path from "path";
import fs from "fs";
import { BACKEND_SHUTDOWN_TIMEOUT_MS, DATABASE_IN_USE, DatabaseInUseError } from "@shared/runtime";
import { defaultDatabasePathForEnv } from "@shared/lib/child-env";
import { configureBackendEnv } from "../../runtime-env";
import {
  ADDITIVE_COLUMNS,
  BACKFILL_SQL,
  PRELAUNCH_SCHEMA_MISMATCH,
  PRELAUNCH_SCHEMA_RESET_HINT,
  SCHEMA_SQL,
} from "@shared/schema";
import { isMissingSchemaObject, openSqliteDatabase } from "./sqlite";

configureBackendEnv();
const requestedPath = process.env.DATABASE_PATH
  ? process.env.DATABASE_PATH.trim() || ":memory:"
  : defaultDatabasePathForEnv(process.env, path.resolve(import.meta.dirname, "../../../.."));
let DB_PATH = requestedPath;

let dbInstance: BetterSqlite3.Database | null = null;
let dbOwner: BetterSqlite3.Database | undefined;
let databaseFile: string | undefined;

function canonicalDatabaseFile(): string {
  if (databaseFile) return databaseFile;
  if (requestedPath === ":memory:") return requestedPath;
  const directory = path.dirname(requestedPath);
  fs.mkdirSync(directory, { recursive: true });
  DB_PATH = path.join(fs.realpathSync.native(directory), path.basename(requestedPath));
  const entry = fs.lstatSync(DB_PATH, { throwIfNoEntry: false });
  // After Start Fresh a filename symlink can remain. SQLite creates its missing target.
  if (entry?.isSymbolicLink() && !fs.existsSync(DB_PATH)) openSqliteDatabase(DB_PATH).close();
  databaseFile = entry ? fs.realpathSync.native(DB_PATH) : DB_PATH;
  return databaseFile;
}

function claimDatabase(filename: string): BetterSqlite3.Database {
  // Keep a write transaction on a stable sidecar for the life of the connection.
  // The OS drops the lock on exit, including a crash. Leave the file in place
  // so every backend contends for the same lock even during startup and shutdown.
  const owner = openSqliteDatabase(`${filename}.owner`);
  try {
    const timeout =
      process.env.NODE_ENV === "test" && process.env.DEUS_TEST_DB_OWNER_NO_WAIT === "1"
        ? 0
        : BACKEND_SHUTDOWN_TIMEOUT_MS;
    owner.pragma(`busy_timeout = ${timeout}`);
    owner.exec("BEGIN IMMEDIATE");
    return owner;
  } catch (error) {
    owner.close();
    if (error instanceof Error && "code" in error && error.code === "SQLITE_BUSY") {
      throw new DatabaseInUseError(filename);
    }
    throw error;
  }
}

interface ColumnInfo {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

function columnsOf(db: BetterSqlite3.Database, table: string): Map<string, ColumnInfo> {
  const rows = db.prepare("SELECT * FROM pragma_table_info(?)").all(table) as ColumnInfo[];
  return new Map(rows.map((row) => [row.name, row]));
}

/** Each trigger's stored SQL (SQLite keeps the statement without its IF NOT EXISTS). */
function triggersOf(db: BetterSqlite3.Database): Map<string, string> {
  const rows = db
    .prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger'")
    .all() as Array<{ name: string; sql: string }>;
  return new Map(rows.map((row) => [row.name, row.sql]));
}

/**
 * What an existing database needs before SCHEMA_SQL, with no reset: a trigger
 * whose body is not the schema's is dropped (CREATE TRIGGER IF NOT EXISTS would
 * keep it; SCHEMA_SQL makes it again), and the ADDITIVE_COLUMNS a table lacks
 * are added (SCHEMA_SQL's indexes may name them). A table not there yet is
 * left to SCHEMA_SQL, which creates it whole. Boards from before New board
 * have no models: they go, and of several in one workspace the first stays, so
 * each workspace's one board can be a unique index.
 */
function prepareForSchema(db: BetterSqlite3.Database, fresh: BetterSqlite3.Database): void {
  const current = triggersOf(fresh);
  for (const [name, sql] of triggersOf(db)) {
    if (current.get(name) !== sql) db.exec(`DROP TRIGGER "${name.replaceAll('"', '""')}"`);
  }
  for (const [table, columns] of Object.entries(ADDITIVE_COLUMNS)) {
    const existing = columnsOf(db, table);
    if (existing.size === 0) continue;
    for (const [column, definition] of Object.entries(columns)) {
      if (!existing.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }
  if (columnsOf(db, "boards").size > 0)
    db.exec(`DELETE FROM boards WHERE coordinator_model IS NULL OR worker_models IS NULL;
      DELETE FROM boards WHERE rowid NOT IN (SELECT min(rowid) FROM boards GROUP BY workspace_id);
      DROP INDEX IF EXISTS idx_boards_workspace;`);
}

/**
 * The database must match SCHEMA_SQL: every column the schema has, as SQLite
 * reports it (type, NOT NULL, default, primary key), and no leftover column an
 * insert would fail on (NOT NULL with no default). A leftover nullable column
 * is harmless and ignored.
 */
function assertSchemaCurrent(db: BetterSqlite3.Database, fresh: BetterSqlite3.Database): void {
  const shape = (c: ColumnInfo) => JSON.stringify([c.type, c.notnull, c.dflt_value, c.pk]);
  const stale: string[] = [];
  const tables = fresh
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ name: string }>;
  for (const { name: table } of tables) {
    const want = columnsOf(fresh, table);
    const have = columnsOf(db, table);
    for (const [name, column] of want) {
      const found = have.get(name);
      if (!found) stale.push(`${table}.${name} is missing`);
      else if (shape(found) !== shape(column))
        stale.push(`${table}.${name} differs from the schema`);
    }
    for (const [name, found] of have) {
      if (!want.has(name) && found.notnull && found.dflt_value === null)
        stale.push(`${table}.${name} is no longer in the schema and is required`);
    }
  }
  if (stale.length > 0) throw new PrelaunchSchemaError(`${stale.join("; ")}.`);
}

class PrelaunchSchemaError extends Error {
  constructor(detail: string) {
    super(`${PRELAUNCH_SCHEMA_MISMATCH} ${detail} ${PRELAUNCH_SCHEMA_RESET_HINT}`);
  }
}

function initDatabase(): BetterSqlite3.Database {
  if (dbInstance) return dbInstance;
  let filename = requestedPath;
  console.log("Opening database:", filename);
  try {
    filename = canonicalDatabaseFile();
    if (filename !== ":memory:") dbOwner = claimDatabase(filename);
    dbInstance = openSqliteDatabase(filename);
    dbInstance.pragma("journal_mode = WAL");
    dbInstance.pragma("foreign_keys = ON");
    dbInstance.pragma("busy_timeout = 5000");
    dbInstance.pragma("optimize");

    // SCHEMA_SQL is the source of truth: a fresh database is created from it,
    // and one that does not match it stops here with the reset hint. One
    // transaction, so another process never sees a trigger missing, and a
    // database that is refused is left exactly as it was.
    const db = dbInstance;
    const fresh = openSqliteDatabase(":memory:");
    try {
      fresh.exec(SCHEMA_SQL);
      db.transaction(() => {
        try {
          prepareForSchema(db, fresh);
          db.exec(SCHEMA_SQL);
          // Only when something lacks it: a database already done is not touched.
          const behind = db
            .prepare(
              `SELECT EXISTS (SELECT 1 FROM sessions WHERE chat IS NULL)
                 OR EXISTS (SELECT 1 FROM turns WHERE ended_at IS NOT NULL AND end_seq IS NULL)
                 OR EXISTS (SELECT 1 FROM workspaces w WHERE first_session_id IS NULL
                   AND EXISTS (SELECT 1 FROM sessions s WHERE s.workspace_id = w.id)) AS behind`
            )
            .get() as { behind: number };
          if (behind.behind) {
            db.exec(BACKFILL_SQL);
            db.exec(SCHEMA_SQL);
          }
        } catch (error) {
          if (!isMissingSchemaObject(error)) throw error;
          throw new PrelaunchSchemaError(`Schema initialization failed: ${error.message}`);
        }
        assertSchemaCurrent(db, fresh);
      }).immediate(); // A held write lock must be reported before diagnosing an old schema.
    } finally {
      fresh.close();
    }

    console.log("Database connected");
    return dbInstance;
  } catch (error) {
    closeDatabaseHandles();
    // A whole stderr line after rollback and close, independent of how Node or Bun prints an Error.
    if (error instanceof PrelaunchSchemaError)
      console.error(JSON.stringify([PRELAUNCH_SCHEMA_MISMATCH, filename]));
    if (error instanceof DatabaseInUseError)
      console.error(JSON.stringify([DATABASE_IN_USE, filename]));
    console.error("Failed to open database:", error);
    throw error;
  }
}

function getDatabase(): BetterSqlite3.Database {
  if (!dbInstance) {
    throw new Error("Database not initialized. Call initDatabase() first.");
  }
  return dbInstance;
}

function closeDatabaseHandles(): void {
  dbInstance?.close();
  dbInstance = null;
  dbOwner?.close();
  dbOwner = undefined;
  databaseFile = undefined;
}

function closeDatabase(): void {
  if (!dbInstance) return;
  console.log("Closing database connection");
  try {
    dbInstance.pragma("optimize");
  } finally {
    closeDatabaseHandles();
  }
}

export { initDatabase, getDatabase, closeDatabase, canonicalDatabaseFile, DB_PATH };
