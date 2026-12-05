import type { Database } from "bun:sqlite";
import type { WorkingCopy } from "../../shared/types";

/** Every registered working copy, by name. */
export function queryWorkspaces(db: Database): WorkingCopy[] {
  return db.query<WorkingCopy, []>("SELECT id,name,path FROM workspaces ORDER BY name").all();
}

/** One registered working copy, or undefined when none has this ID. */
export function queryWorkspaceById(db: Database, id: string): WorkingCopy | undefined {
  return (
    db.query<WorkingCopy, [string]>("SELECT id,name,path FROM workspaces WHERE id=?").get(id) ??
    undefined
  );
}

/** Register a working copy, or update its name and path. */
export function upsertWorkspace(db: Database, entry: WorkingCopy): void {
  db.query(`INSERT INTO workspaces (id,name,path) VALUES (?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,path=excluded.path`).run(
    entry.id,
    entry.name,
    entry.path,
  );
}

/** Forget a registration. */
export function deleteWorkspace(db: Database, id: string): void {
  db.query("DELETE FROM workspaces WHERE id=?").run(id);
}
