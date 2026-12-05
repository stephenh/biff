import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { GhCommand } from "../../../src/server/github/ghCommand";
import { RepositoryUsers } from "../../../src/server/pullRequests/repositoryUsers";
import { Storage } from "../../../src/server/database/storage";

describe("RepositoryUsers", () => {
  let directory: string;
  let storage: Storage;
  beforeEach(async () => {
    directory = await mkdtemp("/tmp/opencode/biff-users-");
    storage = new Storage(`${directory}/biff.sqlite`);
  });
  afterEach(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  test("searches all pages locally across queries and server restarts", async () => {
    // Given a persisted repository list spanning two pages
    const cache = new RepositoryUsers(
      new GhCommand(async () =>
        JSON.stringify([
          {
            data: {
              repository: { mentionableUsers: { nodes: [{ login: "alice", name: "Alice" }] } },
            },
          },
          {
            data: {
              repository: { mentionableUsers: { nodes: [{ login: "bob", name: "Robert" }] } },
            },
          },
        ]),
      ),
      storage,
    );
    await cache.search("example/repo", "alice");

    // When a new server searches by a name without access to GitHub
    await storage.close();
    storage = new Storage(`${directory}/biff.sqlite`);
    const restarted = new RepositoryUsers(
      new GhCommand(async () => {
        throw new Error("offline");
      }),
      storage,
    );
    const users = await restarted.search("Example/Repo", "ROB");

    // Then users from later pages remain searchable
    expect(users).toEqual([{ login: "bob", name: "Robert" }]);
  });

  test("serves stale users while refreshing the list in the background", async () => {
    // Given a cached list older than one week
    let now = 0;
    const cache = new RepositoryUsers(
      new GhCommand(async () => response("alice")),
      storage,
      () => now,
    );
    await cache.search("example/repo", "");
    now = 8 * 24 * 60 * 60 * 1000;

    // And a refresh that cannot complete yet
    const refresh = Promise.withResolvers<string>();
    const restarted = new RepositoryUsers(new GhCommand(() => refresh.promise), storage, () => now);

    // When the reader searches during the refresh
    const users = await restarted.search("example/repo", "");

    // Then the old list is available without waiting for GitHub
    expect(users).toEqual([{ login: "alice", name: null }]);
  });

  test("shares a cold fetch across simultaneous searches", async () => {
    // Given a repository that has not been cached
    let calls = 0;
    const cache = new RepositoryUsers(
      new GhCommand(async () => {
        if (++calls > 1) throw new Error("Duplicate fetch");
        return response("alice");
      }),
      storage,
    );

    // When two searches arrive together
    const users = await Promise.all([
      cache.search("example/repo", "ali"),
      cache.search("example/repo", "ice"),
    ]);

    // Then both receive the shared complete list
    expect(users).toEqual([[{ login: "alice", name: null }], [{ login: "alice", name: null }]]);
  });
  test("sorts cold and cached suggestions by login before limiting results", async () => {
    // Given more than twenty users returned in reverse alphabetical order
    const users = Array.from({ length: 22 }, (_, index) => ({
      login: `user${String(21 - index).padStart(2, "0")}`,
      name: null,
    }));
    const cache = new RepositoryUsers(
      new GhCommand(async () =>
        JSON.stringify([{ data: { repository: { mentionableUsers: { nodes: users } } } }]),
      ),
      storage,
    );

    // When the first search populates the relational cache
    const results = await cache.search("example/repo", "");

    // Then suggestions are alphabetical and limited after sorting
    expect(results).toEqual([...users].reverse().slice(0, 20));
  });

  test("a fetched empty list survives a restart without another GitHub call", async () => {
    // Given a successfully fetched empty user list
    const cache = new RepositoryUsers(
      new GhCommand(async () =>
        JSON.stringify([{ data: { repository: { mentionableUsers: { nodes: [] } } } }]),
      ),
      storage,
    );
    await cache.search("example/repo", "");

    // When a restarted service searches while GitHub is unavailable
    await storage.close();
    storage = new Storage(`${directory}/biff.sqlite`);
    const restarted = new RepositoryUsers(
      new GhCommand(async () => {
        throw new Error("Unexpected fetch");
      }),
      storage,
    );

    // Then the empty result is a valid cached snapshot
    expect(await restarted.search("example/repo", "")).toEqual([]);
  });

  test("a repository discovered through PRs still fetches its first user list", async () => {
    // Given a repository with no user-fetch timestamp
    storage.db.query("INSERT INTO repositories (id) VALUES (?)").run("example/repo");
    const cache = new RepositoryUsers(new GhCommand(async () => response("alice")), storage);

    // When mention suggestions are requested for the first time
    const users = await cache.search("example/repo", "");

    // Then the repository row does not masquerade as a fetched empty list
    expect(users).toEqual([{ login: "alice", name: null }]);
  });

  test("a failed user write rolls back the fetch timestamp and partial list", async () => {
    // Given a database that rejects the second user in a fetched page
    storage.db.exec(
      "CREATE TRIGGER reject_user BEFORE INSERT ON repository_users WHEN NEW.login='bob' BEGIN SELECT RAISE(ABORT, 'write rejected'); END",
    );
    const cache = new RepositoryUsers(
      new GhCommand(async () =>
        JSON.stringify([
          {
            data: {
              repository: {
                mentionableUsers: {
                  nodes: [
                    { login: "alice", name: null },
                    { login: "bob", name: null },
                  ],
                },
              },
            },
          },
        ]),
      ),
      storage,
    );

    // When persistence fails and the service is recreated for a retry
    await cache.search("example/repo", "").catch(() => {});
    const restarted = new RepositoryUsers(new GhCommand(async () => response("charlie")), storage);

    // Then the failed snapshot is fetched again rather than served as a partial success
    expect(await restarted.search("example/repo", "")).toEqual([{ login: "charlie", name: null }]);
  });

  test("cached users and empty snapshots retain their fetch timestamps across restart", async () => {
    // Given a cached user list and an empty snapshot
    storage.db
      .exec(`INSERT INTO repositories (id,users_fetched_at_ms) VALUES ('example/repo',123),('example/empty',456);
      INSERT INTO repository_users (repository_id,login,name) VALUES ('example/repo','zoe',NULL),('example/repo','Alice','Alice');`);

    // When another startup reopens the database
    await storage.close();
    storage = new Storage(`${directory}/biff.sqlite`);

    // Then both cache timestamps survive, including the empty snapshot
    expect(storage.db.query("SELECT * FROM repositories ORDER BY id").all()).toEqual([
      { id: "example/empty", users_fetched_at_ms: 456 },
      { id: "example/repo", users_fetched_at_ms: 123 },
    ]);
    // And cached users are searchable alphabetically without fetching
    const cache = new RepositoryUsers(
      new GhCommand(async () => {
        throw new Error("Unexpected fetch");
      }),
      storage,
      () => 500,
    );
    expect(await cache.search("EXAMPLE/REPO", "")).toEqual([
      { login: "Alice", name: "Alice" },
      { login: "zoe", name: null },
    ]);
  });

  test("puts the PR author first even beyond the twenty-user result limit", async () => {
    // Given an author who sorts after more than twenty other repository users
    const users = Array.from({ length: 22 }, (_, index) => ({
      login: `user${String(index).padStart(2, "0")}`,
      name: null,
    }));
    const cache = new RepositoryUsers(
      new GhCommand(async () =>
        JSON.stringify([{ data: { repository: { mentionableUsers: { nodes: users } } } }]),
      ),
      storage,
    );
    // When a bare @ requests suggestions for that author's PR
    const results = await cache.search("example/repo", "", "user21");
    // Then the author leads the same bounded list
    expect(results).toEqual([users[21], ...users.slice(0, 19)]);
  });

  test("deduplicates the author case-insensitively and retains their display name", async () => {
    // Given a cached author with different login casing
    const cache = new RepositoryUsers(
      new GhCommand(async () =>
        JSON.stringify([
          {
            data: {
              repository: {
                mentionableUsers: {
                  nodes: [
                    { login: "alice", name: null },
                    { login: "Zoe", name: "Zoe Author" },
                  ],
                },
              },
            },
          },
        ]),
      ),
      storage,
    );
    // When the PR author is preferred
    const users = await cache.search("example/repo", "", "zoe");
    // Then their cached profile appears exactly once at the top
    expect(users).toEqual([
      { login: "Zoe", name: "Zoe Author" },
      { login: "alice", name: null },
    ]);
  });

  test("includes an outside PR author absent from the repository user list", async () => {
    // Given a contributor who is not in mentionableUsers
    const cache = new RepositoryUsers(new GhCommand(async () => response("alice")), storage);
    // When their PR requests mention suggestions
    const users = await cache.search("example/repo", "", "outside-contributor");
    // Then the author is still the first available mention
    expect(users).toEqual([
      { login: "outside-contributor", name: null },
      { login: "alice", name: null },
    ]);
  });

  test("filters out the preferred author when searching for someone else", async () => {
    // Given an author whose login does not match the requested user
    const cache = new RepositoryUsers(new GhCommand(async () => response("alice")), storage);
    // When another username is searched
    const users = await cache.search("example/repo", "ALI", "zoe");
    // Then author priority does not override the search filter
    expect(users).toEqual([{ login: "alice", name: null }]);
  });

  test("keeps author priority specific to each PR sharing a repository cache", async () => {
    // Given two PRs in the same cached repository
    const cache = new RepositoryUsers(new GhCommand(async () => response("alice")), storage);
    await cache.search("example/repo", "", "first-author");
    // When suggestions are requested for the other PR
    const users = await cache.search("example/repo", "", "second-author");
    // Then the previous PR's author is not retained in the repository list
    expect(users).toEqual([
      { login: "second-author", name: null },
      { login: "alice", name: null },
    ]);
  });
});

/** Encode a complete GitHub page for a repository user. */
function response(login: string) {
  return JSON.stringify([
    { data: { repository: { mentionableUsers: { nodes: [{ login, name: null }] } } } },
  ]);
}
