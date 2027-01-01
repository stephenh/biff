import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { LocalSnapshot } from "../../shared/workingCopies/workingCopies";
import {
  insertSnapshot,
  querySnapshotIdByDigest,
  querySnapshotJson,
} from "../stores/reviewSnapshotStore";

/**
 * Save an agent session's snapshot, or find an identical saved one.
 *
 * Only agent sessions save snapshots. A later refresh saves a new snapshot rather than rewriting
 * this one.
 */
export function acceptSnapshot(db: Database, snapshot: LocalSnapshot): LocalSnapshot {
  const captured = { ...snapshot };
  delete captured.snapshotId;
  const json = JSON.stringify(captured);
  const digest = createHash("sha256").update(json).digest("hex");
  const existing = querySnapshotIdByDigest(db, digest);
  if (existing) return { ...captured, snapshotId: existing };
  const id = crypto.randomUUID();
  insertSnapshot(db, id, digest, snapshot.workingCopy.id, new Date().toISOString(), json);
  return { ...captured, snapshotId: id };
}

/** Read an accepted capture without needing a live provider or its old commits. */
export function readSnapshot(db: Database, id: string): LocalSnapshot {
  const json = querySnapshotJson(db, id);
  if (json === undefined) throw new Error("Review snapshot not found");
  return { ...JSON.parse(json), snapshotId: id };
}
