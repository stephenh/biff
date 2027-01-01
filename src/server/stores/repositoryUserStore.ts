import type { Database } from "bun:sqlite";
import type { MentionUser } from "../../shared/pullRequests/pullRequests";

/** A repository's saved mention list, and when it was fetched. */
export interface RepositoryUsersSnapshot {
  updatedAt: number;
  users: MentionUser[];
}

/** Remember a repository, such as `owner/name`, which a saved PR refers to. */
export function insertRepository(db: Database, repository: string): void {
  db.query("INSERT INTO repositories (id) VALUES (?) ON CONFLICT(id) DO NOTHING").run(
    repository.toLowerCase(),
  );
}

/** The repository's last complete mention list, shared by every lookup, even across service instances. */
export function queryRepositoryUsers(
  db: Database,
  repo: string,
): RepositoryUsersSnapshot | undefined {
  const row = db
    .query<{ users_fetched_at_ms: number | null }, [string]>(
      "SELECT users_fetched_at_ms FROM repositories WHERE id=?",
    )
    .get(repo);
  if (row?.users_fetched_at_ms == null) return undefined;
  const users = db
    .query<MentionUser, [string]>(
      "SELECT login, name FROM repository_users WHERE repository_id=? ORDER BY login",
    )
    .all(repo);
  return { updatedAt: row.users_fetched_at_ms, users };
}

/**
 * Replace the repository's mention list with a complete fetch, inside the caller's transaction.
 *
 * It upserts the repository's fetch time and each listed user, then deletes the users the fetch no
 * longer lists.
 */
export function storeRepositoryUsers(
  db: Database,
  repo: string,
  users: MentionUser[],
  fetchedAtMs: number,
): void {
  db.query(`INSERT INTO repositories (id, users_fetched_at_ms) VALUES (?, ?)
        ON CONFLICT(id) DO UPDATE SET users_fetched_at_ms=excluded.users_fetched_at_ms`).run(
    repo,
    fetchedAtMs,
  );
  // Update users who are still listed in place, so their row IDs stay the same across refreshes.
  const save = db.query(`INSERT INTO repository_users (repository_id, login, name) VALUES (?, ?, ?)
        ON CONFLICT(repository_id, login) DO UPDATE SET login=excluded.login, name=excluded.name`);
  for (const user of users) save.run(repo, user.login, user.name);
  const logins = new Set(users.map((user) => user.login.toLowerCase()));
  for (const user of queryRepositoryUsers(db, repo)!.users) {
    if (!logins.has(user.login.toLowerCase()))
      db.query("DELETE FROM repository_users WHERE repository_id=? AND login=?").run(
        repo,
        user.login,
      );
  }
}
