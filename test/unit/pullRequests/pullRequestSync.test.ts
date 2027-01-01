import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Storage } from "../../../src/server/database/storage";
import { PullRequestSync } from "../../../src/server/pullRequests/pullRequestSync";
import { readConversation } from "../../../src/server/pullRequests/conversation";
import { queryPullRequestRow } from "../../../src/server/pullRequests/pullRequestStore";
import type { GitHubComment } from "../../../src/shared/discussions/githubComments";
import { FakeGitHub, idleThreadSync, type FakePullRequest } from "../../fakes/FakeGitHub";
import { openInbox } from "../../support/openInbox";

describe("pullRequestSync", () => {
  let storage: Storage;
  let github: FakeGitHub;
  let pr: FakePullRequest;
  let sync: PullRequestSync;
  const alias = "example/repo/1";

  beforeEach(async () => {
    storage = new Storage(":memory:");
    github = new FakeGitHub();
    // PR 1 has one line comment, which started a review thread.
    pr = github.open(alias, { discoverable: false });
    pr.published.inline.push(lineComment(1, "First"));
    pr.threads.push({
      id: "PRRT_1",
      isResolved: false,
      viewerCanResolve: true,
      viewerCanUnresolve: true,
      comments: { nodes: [{ databaseId: 1, lastEditedAt: null }] },
    });
    // Biff has already saved the PR and its conversation.
    sync = openSync();
    await sync.refresh("example/repo", 1);
  });
  afterEach(async () => {
    await sync.drain();
    await storage.close();
  });

  it("refreshes an unchanged PR without downloading its conversation", async () => {
    // Given GitHub can no longer serve the conversation, and the PR hasn't changed
    github.fail("conversation", "GitHub offline");
    // When the PR page refreshes the PR
    await sync.refresh("example/repo", 1);
    // Then the refresh succeeds
    expect(queryPullRequestRow(storage.db, alias)?.refresh_error).toBeNull();
  });

  it("imports a reply that moved the PR's updatedAt", async () => {
    // Given a teammate replied on GitHub
    pr.published.inline.push({ ...lineComment(2, "Reply"), in_reply_to_id: 1 });
    pr.summary.updatedAt = "2026-01-02T00:00:00Z";
    // When the PR page refreshes the PR
    await sync.refresh("example/repo", 1);
    // Then Biff shows the reply
    expect(savedBodies()).toEqual(["First", "Reply"]);
  });

  it("shows a thread as resolved when resolving it didn't move the PR's updatedAt", async () => {
    // Given a teammate resolved the thread on GitHub
    pr.threads[0].isResolved = true;
    // When the PR page refreshes the PR
    await sync.refresh("example/repo", 1);
    // Then Biff shows the thread as resolved
    expect(savedInline()[0].reviewThread?.resolved).toEqual(true);
  });

  it("shows an edited line comment when the PR's updatedAt didn't move", async () => {
    // Given a teammate edited their line comment on GitHub
    pr.published.inline[0].body = "Edited";
    pr.threads[0].comments.nodes[0].lastEditedAt = new Date().toISOString();
    // When the PR page refreshes the PR
    await sync.refresh("example/repo", 1);
    // Then Biff shows the new text
    expect(savedBodies()).toEqual(["Edited"]);
  });

  it("skips the inbox's download when the PR page already saved the conversation", async () => {
    // Given GitHub can no longer serve the conversation
    github.fail("conversation", "GitHub offline");
    // When the inbox reads the unchanged PR
    await openInbox(storage, "reviewer", github).track("example/repo", 1);
    // Then the inbox has nothing to download, so it reports no error
    expect(queryPullRequestRow(storage.db, alias)?.refresh_error).toBeNull();
  });

  it("skips the download when the saved conversation is newer than the inbox's read", async () => {
    // Given the inbox read the PR. Then its updatedAt moved, and the PR page saved the conversation
    const [older] = await github.trackedPullRequests([alias]);
    pr.summary.updatedAt = "2026-01-02T00:00:00Z";
    await sync.refresh("example/repo", 1);
    // And GitHub can no longer serve the conversation
    github.fail("conversation", "GitHub offline");
    // When the inbox syncs the PR's details from its older read
    await sync.syncDetails(older);
    // Then the inbox has nothing to download, so it reports no error
    expect(queryPullRequestRow(storage.db, alias)?.refresh_error).toBeNull();
  });

  it("downloads the conversation again after a failed refresh", async () => {
    // Given a refresh failed
    const outage = github.fail("status", "GitHub offline");
    await sync.refresh("example/repo", 1);
    outage.stop();
    // And a teammate's reply didn't move the PR's updatedAt, so only a full download finds it
    pr.published.inline.push({ ...lineComment(2, "Reply"), in_reply_to_id: 1 });
    // When the reader retries
    await sync.refresh("example/repo", 1);
    // Then Biff shows the reply
    expect(savedBodies()).toEqual(["First", "Reply"]);
  });

  it("imports a new reply on a forced refresh when the PR's updatedAt didn't move", async () => {
    // Given a new reply on GitHub, which hasn't moved the PR's updatedAt yet
    pr.published.inline.push({ ...lineComment(2, "Reply"), in_reply_to_id: 1 });
    // When the browser forces a refresh
    await sync.refresh("example/repo", 1, true);
    // Then Biff shows the reply
    expect(savedBodies()).toEqual(["First", "Reply"]);
  });

  it("downloads the conversation again when Biff restarts as another account", async () => {
    // Given Biff restarts as another account
    github.login = "other";
    sync = openSync();
    // When the PR page refreshes the unchanged PR
    await sync.refresh("example/repo", 1);
    // Then the saved conversation belongs to the new account
    expect(queryPullRequestRow(storage.db, alias)?.conversation_viewer).toEqual("other");
  });

  it("imports a new reply when a refresh is forced during another one's download", async () => {
    // Given a refresh is downloading the conversation, which has no reply yet
    const download = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const read = github.conversation.bind(github);
    github.conversation = async (repo, number) => {
      const conversation = await read(repo, number);
      started.resolve();
      await download.promise;
      return conversation;
    };
    const running = sync.refresh("example/repo", 1, true);
    await started.promise;
    // And a new reply on GitHub
    pr.published.inline.push({ ...lineComment(2, "Reply"), in_reply_to_id: 1 });
    // When the browser forces a refresh before the download ends
    const forced = sync.refresh("example/repo", 1, true);
    download.resolve();
    await Promise.all([running, forced]);
    // Then Biff shows the reply
    expect(savedBodies()).toEqual(["First", "Reply"]);
  });

  it("moves threads to a new head when the conversation download fails", async () => {
    // Given a push, and GitHub can't serve the conversation
    pr.activity.head = "b".repeat(40);
    pr.summary.updatedAt = "2026-01-02T00:00:00Z";
    github.fail("conversation", "GitHub offline");
    // When the PR page refreshes the PR
    const heads: (string | undefined)[] = [];
    sync = openSync({
      refresh: async (_repo, _number, _review, known) => void heads.push(known?.head.sha),
    });
    await sync.refresh("example/repo", 1);
    // Then the threads follow the new head
    expect(heads).toEqual(["b".repeat(40)]);
  });

  it("downloads the conversation once for an edited line comment", async () => {
    // Given a refresh already imported a teammate's edited line comment
    const editedAt = "2026-01-02T00:00:00Z";
    Object.assign(pr.published.inline[0], { body: "Edited", updated_at: editedAt });
    pr.threads[0].comments.nodes[0].lastEditedAt = editedAt;
    await sync.refresh("example/repo", 1);
    // And GitHub can no longer serve the conversation
    github.fail("conversation", "GitHub offline");
    // When the PR page refreshes the PR again
    await sync.refresh("example/repo", 1);
    // Then it has nothing to download, so it reports no error
    expect(queryPullRequestRow(storage.db, alias)?.refresh_error).toBeNull();
  });

  /** Biff's sync as the fake GitHub's current account. */
  function openSync(threadSync = idleThreadSync): PullRequestSync {
    return new PullRequestSync(storage, github.login, github, threadSync);
  }

  function savedInline(): GitHubComment[] {
    return readConversation(storage, alias, github.login).inline;
  }

  function savedBodies(): (string | undefined)[] {
    return savedInline().map((comment) => comment.body);
  }
});

/** A teammate's comment on line 1 of `file.ts`. */
function lineComment(id: number, body: string): GitHubComment {
  return {
    id,
    body,
    user: { login: "teammate" },
    html_url: `https://github.com/example/repo/pull/1#discussion_r${id}`,
    path: "file.ts",
    line: 1,
    side: "RIGHT",
    commit_id: "a".repeat(40),
  };
}
