import type { Database } from "bun:sqlite";
import type { MentionUser } from "../../shared/pullRequests/pullRequests";

/** A repository's saved mention list, and when it was fetched. */
export interface RepositoryUsersSnapshot {
  updatedAt: number;
  users: MentionUser[];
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
  return { updatedAt: row.users_fetched_at_ms, users: queryUsers(db, repo) };
}

/**
 * Upsert the listed users and delete anyone GitHub omitted from the complete list.
 * Call this in the same transaction as upsertRepositoryUsersFetchedAt so a failed write
 * can't leave a partial list that searches will trust for a week.
 */
export function storeRepositoryUsers(db: Database, repo: string, users: MentionUser[]): void {
  // Update users who are still listed in place, so their row IDs stay the same across refreshes.
  const save = db.query(`INSERT INTO repository_users (repository_id, login, name) VALUES (?, ?, ?)
        ON CONFLICT(repository_id, login) DO UPDATE SET login=excluded.login, name=excluded.name`);
  for (const user of users) save.run(repo, user.login, user.name);
  const logins = new Set(users.map((user) => user.login.toLowerCase()));
  for (const user of queryUsers(db, repo)) {
    if (!logins.has(user.login.toLowerCase()))
      db.query("DELETE FROM repository_users WHERE repository_id=? AND login=?").run(
        repo,
        user.login,
      );
  }
}

/** The saved users in login order, including during a refresh. */
function queryUsers(db: Database, repo: string): MentionUser[] {
  return db
    .query<MentionUser, [string]>(
      "SELECT login, name FROM repository_users WHERE repository_id=? ORDER BY login",
    )
    .all(repo);
}
