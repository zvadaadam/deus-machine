import type Database from "better-sqlite3";
import { echoMessageId, type Origin } from "@zvada/agent-server/protocol";
import type { SessionTurn } from "@shared/types/session";

interface TurnRow {
  turn_id: string;
  started_at: number | null;
  ended_at: number | null;
  execution: string | null;
  provider_credential_source: string | null;
  outcome: string | null;
  tokens: string | null;
  cost: number | null;
}

function decodeTurn(row: TurnRow): SessionTurn {
  return {
    turnId: row.turn_id,
    ...(row.started_at !== null && { startedAt: row.started_at }),
    ...(row.ended_at !== null && { endedAt: row.ended_at }),
    ...(row.execution && { execution: JSON.parse(row.execution) }),
    ...(row.provider_credential_source && {
      providerCredentialSource: JSON.parse(row.provider_credential_source),
    }),
    ...(row.outcome && JSON.parse(row.outcome)),
    ...(row.tokens && { tokens: JSON.parse(row.tokens) }),
    ...(row.cost !== null && { cost: row.cost }),
  };
}

export function getTurn(
  db: Database.Database,
  sessionId: string,
  turnId: string
): SessionTurn | undefined {
  const row = db
    .prepare("SELECT * FROM turns WHERE session_id = ? AND turn_id = ?")
    .get(sessionId, turnId) as TurnRow | undefined;
  return row && decodeTurn(row);
}

/**
 * SQL, after a `SELECT`, for the stored turn a queued id ran as: its newest retry under the id it
 * stood in for, else the turn with that id. Keep outer columns in WHERE. The SQLite shipped
 * with older Macs cannot resolve them in a subquery's ORDER BY.
 */
export const turnRanAs = (session: string, id: string) =>
  `FROM turns WHERE session_id = ${session} AND turn_id = COALESCE((
     SELECT turn_id FROM turns WHERE session_id = ${session} AND requested_turn_id = ${id}
     ORDER BY COALESCE(started_at, ended_at, 0) DESC, turn_id DESC LIMIT 1
   ), ${id})`;

/** Resolve a stored turn id by its engine id or the original id a queued retry stood in for. */
export function findTurnId(
  db: Database.Database,
  sessionId: string,
  turnId: string
): string | undefined {
  const row = db
    .prepare<
      [string, string, string, string],
      { turn_id: string }
    >(`SELECT turn_id ${turnRanAs("?", "?")}`)
    .get(sessionId, sessionId, turnId, turnId);
  return row?.turn_id;
}

/** Over `messages m`: a turn's initial user echo, once its text is stored (a receipt). */
export const STORED_ECHO = `m.role = 'user' AND m.steer_id IS NULL AND EXISTS (SELECT 1 FROM parts p
  WHERE p.message_id = m.id AND p.type = 'text' AND length(json_extract(p.data, '$.text')) > 0)`;

/** A person's turn's initial user echo is a receipt once its text is stored. Look up just the requested message IDs. */
export function receivedUserTurns(
  db: Database.Database,
  requested: { sessionId: string; turnId: string }[]
) {
  if (!requested.length) return new Set<string>();
  const rows = db
    .prepare<[string], { turn_id: string }>(
      `SELECT m.turn_id FROM json_each(?) r CROSS JOIN messages m ON m.id = json_extract(r.value, '$[0]')
     WHERE m.session_id = json_extract(r.value, '$[1]') AND m.turn_id = json_extract(r.value, '$[2]')
     AND m.origin IS NULL AND ${STORED_ECHO}`
    )
    .all(
      JSON.stringify(
        requested.map(({ sessionId, turnId }) => [echoMessageId(turnId), sessionId, turnId])
      )
    );
  return new Set(rows.map((row) => row.turn_id));
}

/** Most recent turns first, including an outcome with no messages. */
export function recentTurns(db: Database.Database, sessionId: string, limit = 50) {
  return db
    .prepare<[string, number], TurnRow>(
      `SELECT * FROM turns WHERE session_id = ?
    ORDER BY COALESCE(started_at, ended_at, 0) DESC, turn_id DESC LIMIT ?`
    )
    .all(sessionId, limit)
    .map(decodeTurn);
}

/** Page-associated turns plus outcomes that have no message at all. A turn whose
 * messages are paginated away must not appear as an empty response. */
export function getTurnsForMessages(
  db: Database.Database,
  sessionId: string,
  messages: readonly { turn_id?: string | null }[]
): SessionTurn[] {
  const turnIds = [...new Set(messages.flatMap((m) => (m.turn_id ? [m.turn_id] : [])))];
  const rows = db
    .prepare(
      `
    SELECT * FROM turns AS t WHERE session_id = ? AND (
      turn_id IN (SELECT value FROM json_each(?)) OR NOT EXISTS (
        SELECT 1 FROM messages AS m WHERE m.session_id = t.session_id AND m.turn_id = t.turn_id
      )
    ) ORDER BY COALESCE(started_at, ended_at), turn_id
  `
    )
    .all(sessionId, JSON.stringify(turnIds)) as TurnRow[];
  return rows.map(decodeTurn);
}

type StoredTurn = SessionTurn & { cancelledBy?: Origin; requestedTurnId?: string };

/** Replaces one already-merged record; accounting is never summed on write. */
export function saveTurn(db: Database.Database, sessionId: string, turn: StoredTurn): void {
  const json = (value: unknown) => (value === undefined ? null : JSON.stringify(value));
  db.prepare(
    `
    INSERT INTO turns (session_id, turn_id, started_at, ended_at, execution,
      provider_credential_source, outcome, tokens, cost, cancelled_by, requested_turn_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id, turn_id) DO UPDATE SET
      started_at = excluded.started_at, ended_at = excluded.ended_at,
      execution = excluded.execution, provider_credential_source = excluded.provider_credential_source,
      outcome = excluded.outcome, tokens = excluded.tokens, cost = excluded.cost,
      cancelled_by = COALESCE(excluded.cancelled_by, turns.cancelled_by),
      requested_turn_id = COALESCE(excluded.requested_turn_id, turns.requested_turn_id)
  `
  ).run(
    sessionId,
    turn.turnId,
    turn.startedAt ?? null,
    turn.endedAt ?? null,
    json(turn.execution),
    json(turn.providerCredentialSource),
    json(
      turn.stopReason === undefined
        ? undefined
        : {
            stopReason: turn.stopReason,
            finishReason: turn.finishReason,
            error: turn.error,
            undeliveredSteers: turn.undeliveredSteers,
          }
    ),
    json(turn.tokens),
    turn.cost ?? null,
    json(turn.cancelledBy),
    turn.requestedTurnId ?? null
  );
}
