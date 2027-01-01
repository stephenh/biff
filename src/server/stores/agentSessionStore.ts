import type { Database } from "bun:sqlite";
import type { ReviewThread } from "../../shared/reviews/reviewThreads";
import type { ReviewId } from "../../shared/reviews/reviews";

export interface AgentSessionRow {
  id: string;
  working_copy_id: string;
  agent_session: string;
  snapshot_id: string;
  review_id: ReviewId;
  acknowledged: number;
  updated_at: string;
  finished: number;
  /** The threads as the session finished, so later comments on the review don't change an ended conversation. */
  finished_threads: string | null;
  /** The review's `human_change_version` as the session finished; unused while it is open. */
  finished_human_change_version: number;
}

/** One session by its ID. */
export function querySession(db: Database, id: string): AgentSessionRow | undefined {
  return (
    db.query<AgentSessionRow, [string]>("SELECT * FROM agent_sessions WHERE id=?").get(id) ??
    undefined
  );
}

/**
 * The recent sessions that still matter to their agents, in every working copy.
 *
 * A session counts when it was active since `since` and is open, or finished with feedback the
 * agent hasn't acknowledged.
 */
export function queryResumableSessions(
  db: Database,
  since: string,
): Pick<AgentSessionRow, "id" | "agent_session">[] {
  return db
    .query<Pick<AgentSessionRow, "id" | "agent_session">, [string]>(
      `SELECT id,agent_session FROM agent_sessions WHERE updated_at>=?
        AND (finished=0 OR finished_human_change_version>acknowledged)`,
    )
    .all(since);
}

/**
 * Whether the review has an open session on this agent host that was active since `since`.
 *
 * `host` is an `agent_session` prefix, such as `opencode:`.
 */
export function queryHasOpenSession(
  db: Database,
  review: ReviewId,
  host: string,
  since: string,
): boolean {
  return Boolean(
    db
      .query(
        `SELECT 1 FROM agent_sessions WHERE review_id=?1 AND finished=0
          AND substr(agent_session,1,length(?2))=?2 AND updated_at>=?3`,
      )
      .get(review, host, since),
  );
}

/** The dashboard shows open reviews across working copies, most recently updated first. */
export function queryActiveSessions(db: Database, since: string): AgentSessionRow[] {
  return db
    .query<AgentSessionRow, [string]>(
      "SELECT * FROM agent_sessions WHERE finished=0 AND updated_at>=? ORDER BY updated_at DESC",
    )
    .all(since);
}

/** The IDs of one agent conversation's open sessions in a working copy. */
export function queryOpenSessionIds(
  db: Database,
  workingCopy: string,
  agentSession: string,
): string[] {
  return db
    .query<{ id: string }, [string, string]>(
      "SELECT id FROM agent_sessions WHERE working_copy_id=? AND agent_session=? AND finished=0",
    )
    .all(workingCopy, agentSession)
    .map((row) => row.id);
}

/** Insert an open session that has acknowledged nothing yet. */
export function insertSession(
  db: Database,
  id: string,
  workingCopy: string,
  agentSession: string,
  snapshotId: string,
  reviewId: ReviewId,
  updatedAt: string,
): void {
  db.query(`INSERT INTO agent_sessions (id,working_copy_id,agent_session,snapshot_id,review_id,
    acknowledged,updated_at,finished,finished_human_change_version) VALUES (?,?,?,?,?,0,?,0,0)`).run(
    id,
    workingCopy,
    agentSession,
    snapshotId,
    reviewId,
    updatedAt,
  );
}

/** Delete sessions with no activity since `before`. */
export function deleteSessionsBefore(db: Database, before: string): void {
  db.query("DELETE FROM agent_sessions WHERE updated_at<?").run(before);
}

/** Raise a session's acknowledgement to `version`, unless it is already higher. */
export function updateSessionAcknowledged(
  db: Database,
  id: string,
  version: number,
  updatedAt: string,
): void {
  db.query(
    "UPDATE agent_sessions SET acknowledged=max(acknowledged,?),updated_at=? WHERE id=?",
  ).run(version, updatedAt, id);
}

/** Finish an open session, and save its current threads and `humanChangeVersion`. */
export function updateSessionFinished(
  db: Database,
  id: string,
  threads: ReviewThread[],
  humanChangeVersion: number,
  updatedAt: string,
): void {
  db.query(`UPDATE agent_sessions SET finished=1,finished_threads=?,finished_human_change_version=?,updated_at=?
    WHERE id=? AND finished=0`).run(JSON.stringify(threads), humanChangeVersion, updatedAt, id);
}

/**
 * Point an open session at a new snapshot and review. Returns false when the session has finished.
 *
 * Moving to a different review resets the acknowledgement to 0.
 */
export function updateSessionSnapshot(
  db: Database,
  id: string,
  snapshotId: string,
  reviewId: ReviewId,
  updatedAt: string,
): boolean {
  const saved = db
    .query(`UPDATE agent_sessions SET snapshot_id=?,review_id=?,
      acknowledged=CASE WHEN review_id=? THEN acknowledged ELSE 0 END,updated_at=? WHERE id=? AND finished=0`)
    .run(snapshotId, reviewId, reviewId, updatedAt, id);
  return saved.changes > 0;
}

/** Move `from`'s agent sessions to `to` when two reviews merge. */
export function updateMergedSessions(db: Database, from: ReviewId, to: ReviewId): void {
  db.query("UPDATE agent_sessions SET review_id=? WHERE review_id=?").run(to, from);
}
