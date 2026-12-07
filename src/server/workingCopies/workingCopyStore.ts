import type { Database } from "bun:sqlite";
import type { WorkingCopy } from "../../shared/workingCopies/workingCopies";

/** Every registered working copy, by name. */
export function queryWorkingCopies(db: Database): WorkingCopy[] {
  return db.query<WorkingCopy, []>("SELECT id,name,path FROM working_copies ORDER BY name").all();
}

/** One registered working copy, or undefined when none has this ID. */
export function queryWorkingCopyById(db: Database, id: string): WorkingCopy | undefined {
  return (
    db.query<WorkingCopy, [string]>("SELECT id,name,path FROM working_copies WHERE id=?").get(id) ??
    undefined
  );
}

/** Register a working copy, or update its name and path. */
export function upsertWorkingCopy(db: Database, entry: WorkingCopy): void {
  db.query(`INSERT INTO working_copies (id,name,path) VALUES (?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,path=excluded.path`).run(
    entry.id,
    entry.name,
    entry.path,
  );
}

/** Forget a registration. */
export function deleteWorkingCopy(db: Database, id: string): void {
  db.query("DELETE FROM working_copies WHERE id=?").run(id);
}
