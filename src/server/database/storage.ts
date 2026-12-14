import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createSchema } from "./schema";
import { migrate } from "./migrations";

/** Biff's one SQLite connection. Opening it creates a new database's schema and runs migrations. */
export class Storage {
  readonly db: Database;
  private writes = new Map<string, Promise<unknown>>();

  /** Open `file`, or an in-memory database for `":memory:"`. */
  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.db = new Database(file, { create: true });
    if (file !== ":memory:") chmodSync(file, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      PRAGMA foreign_keys=ON;`);
    // Replaying the baseline on every startup would recreate tables retired by future migrations.
    if (
      !this.db
        .query("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'")
        .get()
    )
      createSchema(this.db);
    migrate(this.db);

    // A delete leaves free pages inside the file, so the file stays at its largest size. VACUUM
    // can't run inside a migration's transaction, so it runs here, before the daemon listens.
    const free = this.db
      .query<{ freelist_count: number }, []>("PRAGMA freelist_count")
      .get()!.freelist_count;
    const pages = this.db.query<{ page_count: number }, []>("PRAGMA page_count").get()!.page_count;
    // Only a large delete, such as migration 54, frees more than half the file. Ordinary pruning
    // frees a few pages that later writes reuse. VACUUM of a 345 MB database takes about 2 seconds.
    if (free * 2 > pages) this.db.exec("VACUUM");
  }

  /**
   * Run `operation` after every earlier operation with the same `domain` key, such as `"review"`.
   *
   * The queues are per `Storage`, so every service that shares this connection shares them.
   * GitHub calls may await network I/O; never leave a SQLite transaction open during those awaits.
   * Each service commits its completed mutation synchronously before acknowledging it.
   */
  serialize<T>(domain: string, operation: () => Promise<T>): Promise<T> {
    const pending = (this.writes.get(domain) ?? Promise.resolve()).then(operation);
    // Release completed queues so a key per edited file doesn't retain every file's contents.
    const tail = pending.then(release, release);
    const writes = this.writes;
    writes.set(domain, tail);
    return pending;

    /** A later operation may already have extended this queue. */
    function release() {
      if (writes.get(domain) === tail) writes.delete(domain);
    }
  }

  /** Wait for the operations already queued, then close the connection. */
  async close() {
    await Promise.all(this.writes.values());
    this.db.close();
  }
}

/**
 * In-process state shared by everything that uses one database, created on first use.
 *
 * Queues, listeners, and generation counters must be shared by every service over the same
 * `Storage`, and must not leak between two databases, such as two tests.
 * I.e. `const generations = perStorage(() => new Map<string, number>())`, then `generations(storage)`.
 */
export function perStorage<T extends object>(create: () => T): (storage: Storage) => T {
  const values = new WeakMap<Storage, T>();
  return (storage) => {
    let value = values.get(storage);
    if (!value) {
      value = create();
      values.set(storage, value);
    }
    return value;
  };
}
