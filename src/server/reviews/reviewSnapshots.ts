import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { GitWorkingTree, LocalSnapshot } from "../../shared/types";

/** Accept complete captures only; subsequent session saves reference rather than rewrite them. */
export function acceptSnapshot(db: Database, snapshot: LocalSnapshot): LocalSnapshot {
  const captured = { ...snapshot };
  delete captured.snapshotId;
  const json = JSON.stringify(captured);
  const digest = createHash("sha256").update(json).digest("hex");
  const existing = db
    .query<{ id: string }, [string]>("SELECT id FROM review_snapshots WHERE digest=?")
    .get(digest);
  if (existing) return { ...captured, snapshotId: existing.id };
  const id = crypto.randomUUID();
  db.query(
    "INSERT INTO review_snapshots (id,digest,working_copy_id,captured_at,snapshot_json) VALUES (?,?,?,?,?)",
  ).run(id, digest, snapshot.workingCopy.id, new Date().toISOString(), json);
  return { ...captured, snapshotId: id };
}

/** Read an accepted capture without needing a live provider or its old commits. */
export function readSnapshot(db: Database, id: string): LocalSnapshot {
  const row = db
    .query<{ snapshot_json: string }, [string]>(
      "SELECT snapshot_json FROM review_snapshots WHERE id=?",
    )
    .get(id);
  if (!row) throw new Error("Review snapshot not found");
  return { ...JSON.parse(row.snapshot_json), snapshotId: id };
}

/** Recover server-recorded freshness stamps, never caller-supplied filesystem coordinates. */
export function readWorkingTree(
  db: Database,
  workingCopy: string,
  version: string,
): GitWorkingTree | undefined {
  const row = db
    .query<{ snapshot_json: string }, [string, string]>(`SELECT snapshot_json FROM review_snapshots
    WHERE working_copy_id=? AND json_extract(snapshot_json,'$.selected.commit_id')=? LIMIT 1`)
    .get(workingCopy, version);
  return row ? (JSON.parse(row.snapshot_json) as LocalSnapshot).workingTree : undefined;
}
