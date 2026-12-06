import type { Storage } from "../database/storage";
import type { MentionUser } from "../../shared/types";
import type { RunCommand } from "../daemon/commands";
import {
  queryRepositoryUsers,
  storeRepositoryUsers,
  type RepositoryUsersSnapshot,
} from "./repositoryUserStore";

const week = 7 * 24 * 60 * 60 * 1000;

/** Persist complete repository mention lists and serve stale users during weekly refreshes. */
export class RepositoryUsers {
  private pending = new Map<string, Promise<RepositoryUsersSnapshot>>();
  private retryAfter = new Map<string, number>();

  constructor(
    private run: RunCommand,
    private storage: Storage,
    private now: () => number = Date.now,
  ) {}

  /** Share the repository cache while ranking each PR's author before the result limit. */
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

  /** Deduplicate refreshes and back off failures while keeping the last complete snapshot. */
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

  /** Publish only a complete paginated list so searches never see a partial refresh. */
  private async fetch(repo: string): Promise<RepositoryUsersSnapshot> {
    const [owner, name] = repo.split("/");
    const query = `query($owner: String!, $name: String!, $endCursor: String) {
      repository(owner: $owner, name: $name) {
        mentionableUsers(first: 100, after: $endCursor) {
          nodes { login name }
          pageInfo { hasNextPage endCursor }
        }
      }
    }`;
    const pages: { data: { repository: { mentionableUsers: { nodes: MentionUser[] } } | null } }[] =
      JSON.parse(
        await this.run([
          "gh",
          "api",
          "graphql",
          "--paginate",
          "--slurp",
          "-f",
          `query=${query}`,
          "-f",
          `owner=${owner}`,
          "-f",
          `name=${name}`,
        ]),
      );
    if (!pages.length || pages.some((page) => !page.data.repository))
      throw new Error("Repository is unavailable");
    const users = pages.flatMap((page) => page.data.repository!.mentionableUsers.nodes);
    this.storage.db.transaction(() =>
      storeRepositoryUsers(this.storage.db, repo, users, this.now()),
    )();
    this.retryAfter.delete(repo);
    return queryRepositoryUsers(this.storage.db, repo)!;
  }
}
