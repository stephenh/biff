import { upsertRepositoryUsersFetchedAt } from "../stores/repositoryStore";
import type { Storage } from "../database/storage";
import type { MentionUser } from "../../shared/pullRequests/pullRequests";
import type { GitHubClient } from "../github/githubClient";
import { queryPullRequestRow } from "../stores/prStore";
import { prAlias } from "../../shared/reviews/reviewAliases";
import {
  queryRepositoryUsers,
  storeRepositoryUsers,
  type RepositoryUsersSnapshot,
} from "../stores/repositoryUserStore";

const week = 7 * 24 * 60 * 60 * 1000;

/**
 * Each repository's @-mention suggestions, saved in SQLite and refreshed from GitHub weekly.
 *
 * A search answers from the saved list, even while a refresh of an old list runs.
 */
export class RepositoryUsers {
  private pending = new Map<string, Promise<RepositoryUsersSnapshot>>();
  private retryAfter = new Map<string, number>();

  constructor(
    private github: Pick<GitHubClient, "mentionableUsers" | "pullRequest">,
    private storage: Storage,
    private now: () => number = Date.now,
  ) {}

  /** GitHub's mention suggestions for the PR's repository that match `search`, author first. */
  async mentions(repo: string, number: number, search: string): Promise<MentionUser[]> {
    if (search.length > 100) throw new Error("Mention search is too long");
    // A PR Biff saved already has its author, so typing doesn't read the PR on every keystroke.
    const saved = queryPullRequestRow(this.storage.db, prAlias(repo, number));
    const author = saved?.author ?? (await this.github.pullRequest(repo, number)).user.login;
    return this.search(repo, search, author);
  }

  /**
   * Up to 20 saved users matching `query`, with `preferredLogin`, such as the PR's author, first.
   */
  async search(repo: string, query: string, preferredLogin?: string): Promise<MentionUser[]> {
    repo = repo.toLowerCase();
    let snapshot = queryRepositoryUsers(this.storage.db, repo);
    if (!snapshot) snapshot = await this.refresh(repo);
    else if (
      this.now() - snapshot.updatedAt >= week &&
      this.now() >= (this.retryAfter.get(repo) ?? 0)
    ) {
      void this.refresh(repo).catch((error) =>
        console.warn(`Could not refresh mention users for ${repo}:`, error),
      );
    }
    // Outside contributors can author a PR without appearing in mentionableUsers.
    const preferred = preferredLogin
      ? (snapshot.users.find(
          (user) => user.login.toLowerCase() === preferredLogin.toLowerCase(),
        ) ?? { login: preferredLogin, name: null })
      : undefined;
    const users = preferred
      ? [
          preferred,
          ...snapshot.users.filter(
            (user) => user.login.toLowerCase() !== preferred.login.toLowerCase(),
          ),
        ]
      : snapshot.users;
    const needle = query.trim().toLowerCase();
    return users
      .filter((user) => `${user.login} ${user.name ?? ""}`.toLowerCase().includes(needle))
      .slice(0, 20);
  }

  /**
   * Refresh the repository's list from GitHub. A call while one runs joins it.
   *
   * After a failure, searches keep the last saved list, and the next refresh waits an hour.
   */
  private refresh(repo: string): Promise<RepositoryUsersSnapshot> {
    const existing = this.pending.get(repo);
    if (existing) return existing;
    const promise = this.fetch(repo)
      .catch((error) => {
        this.retryAfter.set(repo, this.now() + 60 * 60 * 1000);
        throw error;
      })
      .finally(() => this.pending.delete(repo));
    this.pending.set(repo, promise);
    return promise;
  }

  /** Read every page of the repository's mentionable users, then save the whole list at once. */
  private async fetch(repo: string): Promise<RepositoryUsersSnapshot> {
    const users = await this.github.mentionableUsers(repo);
    const db = this.storage.db;
    db.transaction(() => {
      upsertRepositoryUsersFetchedAt(db, repo, this.now());
      storeRepositoryUsers(db, repo, users);
    })();
    this.retryAfter.delete(repo);
    return queryRepositoryUsers(this.storage.db, repo)!;
  }
}
