import type { Database } from "bun:sqlite";

/** Save the file stamps of a Git working tree as `version`, or update their time if already saved. */
export function upsertWorkingTree(
  db: Database,
  workingCopy: string,
  version: string,
  json: string,
  recordedAtMs: number,
): void {
  db.query(`INSERT INTO git_working_trees (working_copy_id,version,working_tree_json,recorded_at_ms)
      VALUES (?,?,?,?)
      ON CONFLICT(working_copy_id,version) DO UPDATE SET recorded_at_ms=excluded.recorded_at_ms`).run(
    workingCopy,
    version,
    json,
    recordedAtMs,
  );
}

/** The saved file stamps of a working copy's `version`, such as `worktree:<sha256>`. */
export function queryWorkingTreeJson(
  db: Database,
  workingCopy: string,
  version: string,
): string | undefined {
  return (
    db
      .query<{ working_tree_json: string }, [string, string]>(
        "SELECT working_tree_json FROM git_working_trees WHERE working_copy_id=? AND version=?",
      )
      .get(workingCopy, version)?.working_tree_json ?? undefined
  );
}

/** Delete a working copy's file stamps recorded before `beforeMs`. */
export function deleteWorkingTreesBefore(
  db: Database,
  workingCopy: string,
  beforeMs: number,
): void {
  db.query("DELETE FROM git_working_trees WHERE working_copy_id=? AND recorded_at_ms<?").run(
    workingCopy,
    beforeMs,
  );
}
