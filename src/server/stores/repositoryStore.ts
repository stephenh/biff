import type { Database } from "bun:sqlite";

/** Remember a repository, such as `owner/name`, which a saved PR refers to. */
export function insertRepository(db: Database, repository: string): void {
  db.query("INSERT INTO repositories (id) VALUES (?) ON CONFLICT(id) DO NOTHING").run(
    repository.toLowerCase(),
  );
}

/** Record when GitHub returned the complete mention list, even if the list was empty. */
export function upsertRepositoryUsersFetchedAt(
  db: Database,
  repo: string,
  fetchedAtMs: number,
): void {
  db.query(`INSERT INTO repositories (id, users_fetched_at_ms) VALUES (?, ?)
        ON CONFLICT(id) DO UPDATE SET users_fetched_at_ms=excluded.users_fetched_at_ms`).run(
    repo,
    fetchedAtMs,
  );
}
