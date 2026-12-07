import type { Database } from "bun:sqlite";

/** The ID of the snapshot whose JSON hashes to `digest`, if one is saved. */
export function querySnapshotIdByDigest(db: Database, digest: string): string | undefined {
  return (
    db.query<{ id: string }, [string]>("SELECT id FROM review_snapshots WHERE digest=?").get(digest)
      ?.id ?? undefined
  );
}

/** Save a new snapshot. `capturedAt` is an ISO time. */
export function insertSnapshot(
  db: Database,
  id: string,
  digest: string,
  workingCopy: string,
  capturedAt: string,
  json: string,
): void {
  db.query(
    "INSERT INTO review_snapshots (id,digest,working_copy_id,captured_at,snapshot_json) VALUES (?,?,?,?,?)",
  ).run(id, digest, workingCopy, capturedAt, json);
}

/** One snapshot's saved JSON. */
export function querySnapshotJson(db: Database, id: string): string | undefined {
  return (
    db
      .query<{ snapshot_json: string }, [string]>(
        "SELECT snapshot_json FROM review_snapshots WHERE id=?",
      )
      .get(id)?.snapshot_json ?? undefined
  );
}

/**
 * Delete snapshots captured before `before`, except those an agent session references.
 *
 * `before` is an ISO time, compared as text against `captured_at`.
 */
export function deleteUnreferencedSnapshots(db: Database, before: string): void {
  db.query(`DELETE FROM review_snapshots WHERE captured_at<?
    AND NOT EXISTS (SELECT 1 FROM agent_sessions WHERE agent_sessions.snapshot_id=review_snapshots.id)`).run(
    before,
  );
}
