import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { GitWorkingTree, LocalSnapshot } from "../../shared/types";
import {
  insertSnapshot,
  querySnapshotIdByDigest,
  querySnapshotJson,
  querySnapshotJsonByVersion,
} from "./reviewSnapshotStore";

/** Accept complete captures only; subsequent session saves reference rather than rewrite them. */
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

/** Recover server-recorded freshness stamps, never caller-supplied filesystem coordinates. */
export function readWorkingTree(
  db: Database,
  workingCopy: string,
  version: string,
): GitWorkingTree | undefined {
  const json = querySnapshotJsonByVersion(db, workingCopy, version);
  return json === undefined ? undefined : (JSON.parse(json) as LocalSnapshot).workingTree;
}
