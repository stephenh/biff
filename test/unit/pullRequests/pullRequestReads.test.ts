import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { PullRequestReads } from "../../../src/server/pullRequests/pullRequestReads";
import { PullRequestSync } from "../../../src/server/pullRequests/pullRequestSync";
import { overviewAndStatus } from "../../../src/server/github/githubClient";
import { updateGitHubMessage } from "../../../src/server/stores/reviewMessageStore";
import { updateGitHubResolution } from "../../../src/server/stores/reviewThreadStore";
import { readConversation } from "../../../src/server/pullRequests/conversation";
import { saveCommentReceipt } from "../../../src/server/pullRequests/conversationImport";
import { Storage } from "../../../src/server/database/storage";
import { startReviewReconciliation } from "../../../src/server/reviews/reconciliationJobs";
import type { Conversation } from "../../../src/shared/discussions/githubComments";
import type { PullRequest, PullRequestStatus } from "../../../src/shared/pullRequests/pullRequests";
import { reviewWaitingStatus } from "../../../src/server/inbox/newChanges";
import { createCaller } from "../../../src/server/trpc/router";
import { testServices } from "../../support/testServices";
import { idleThreadSync } from "../../fakes/FakeGitHub";
import {
  readDiscussion,
  updateDiscussion,
} from "../../../src/server/discussions/discussionThreads";
import type { ReviewThread } from "../../../src/shared/discussions/discussion";
import { editOrDeleteInDiscussion } from "../../../src/server/discussions/discussionActions";

describe("pullRequestReads", () => {
  let storage: Storage;
  let reads: PullRequestReads;
  let sync: PullRequestSync;
  let now: number;
  let source: ReturnType<typeof fixture>;
  const scope = "example/repo/1";

  /** Open the PR cache and its sync for this viewer using the test clock. */
  function openReads(viewer = "me", threadSync = idleThreadSync): PullRequestReads {
    sync = new PullRequestSync(storage, viewer, source, threadSync, () => now);
    return new PullRequestReads(storage, viewer, sync);
  }

  beforeEach(() => {
    storage = new Storage(":memory:");
    now = Date.now();
    source = fixture();
    reads = openReads();
  });
  afterEach(async () => {
    await sync.drain();
    await storage.close();
  });

  it("warm API reads return while GitHub and review reconciliation are held", async () => {
    // Given saved PR resources and an unrelated held reconciliation prerequisite
    await sync.refresh("example/repo", 1);
    const held = Promise.withResolvers<void>();
    startReviewReconciliation(storage, scope, { head: "head", base: "base" }, [], async () => {
      await held.promise;
    });
    // And all future remote reads are held
    source.conversation = async () => {
      await held.promise;
      return conversation();
    };
    now += 120_001;
    // This test's reads use a held source and a controllable clock.
    const caller = createCaller({ ...testServices(storage), prReads: reads });
    try {
      // When the browser requests its saved conversation
      const response = await caller.pr.conversation({ pr: { repo: "example/repo", number: 1 } });
      // Then it receives real content without waiting for either remote work or reconciliation
      expect(response).toMatchObject({
        data: { comments: [{ body: "Saved feedback" }] },
        sync: { refreshing: true },
      });
    } finally {
      held.resolve();
    }
  });

  it("cold reads report pending rather than inventing an empty conversation", async () => {
    // Given a PR with no saved snapshot and a held first fetch
    const held = Promise.withResolvers<Conversation>();
    source.conversation = () => held.promise;
    try {
      // When the conversation is requested
      const response = await reads.read("example/repo", 1, "conversation");
      // Then the response explicitly describes the missing snapshot
      expect(response).toEqual({ sync: { updatedAt: null, refreshing: true } });
    } finally {
      held.resolve(conversation());
    }
  });

  it("cold reads have no data", async () => {
    // Given an unknown PR
    // When its overview is requested
    const response = await reads.read("example/repo", 1, "overview");
    // Then clients can distinguish initial preparation from a complete snapshot
    expect(response.data).toBeUndefined();
  });

  it("reconstructs coordinates, permissions, bot identity, and review summaries", async () => {
    // Given a complete remote discussion
    await sync.refresh("example/repo", 1);
    // When the saved discussion is read without GitHub
    const response = await reads.read("example/repo", 1, "conversation");
    // Then the existing conversation contract retains the information needed by the viewer
    expect(response.data).toMatchObject({
      comments: [{ body: "Saved feedback", user: { login: "bot", type: "Bot" } }],
      inline: [
        {
          id: 2,
          path: "src/file.ts",
          line: 3,
          original_line: 2,
          side: "RIGHT",
          commit_id: "head",
          reviewThread: { id: "thread", resolved: false, canResolve: true, canReopen: true },
        },
      ],
      reviews: [{ id: 3, body: "Looks good", state: "APPROVED", commit_id: "head" }],
      viewer: "me",
    });
  });

  it("all resource reads share one in-flight refresh", async () => {
    // Given a held first refresh
    const held = Promise.withResolvers<Conversation>();
    let calls = 0;
    source.conversation = () => {
      calls++;
      return held.promise;
    };
    try {
      // When multiple tabs request different projections of the same PR
      await Promise.all([
        reads.read("Example/Repo", 1, "overview"),
        reads.read("example/repo", 1, "status"),
        reads.read("example/repo", 1, "conversation", true),
      ]);
    } finally {
      held.resolve(conversation());
    }
    await sync.drain();
    // Then Biff downloads the conversation once
    expect(calls).toEqual(1);
  });

  it("fresh local polling makes no additional GitHub calls", async () => {
    // Given a complete fresh snapshot
    await sync.refresh("example/repo", 1);
    let calls = 0;
    source.conversation = async () => {
      calls++;
      return conversation();
    };
    // When the browser polls all resources
    await Promise.all([
      reads.read("example/repo", 1, "overview"),
      reads.read("example/repo", 1, "status"),
      reads.read("example/repo", 1, "conversation"),
    ]);
    // Then polling stays entirely local
    expect(calls).toEqual(0);
  });

  it("refreshes a PR when its saved reads are a minute old", async () => {
    // Given a complete snapshot from a minute ago
    await sync.refresh("example/repo", 1);
    now += 60_000;
    // When the browser polls the PR
    const response = await reads.read("example/repo", 1, "overview");
    // Then a refresh runs in the background
    expect(response.sync.refreshing).toEqual(true);
  });

  it("a failed discussion fetch retains the complete saved conversation", async () => {
    // Given saved feedback and a later GitHub failure
    await sync.refresh("example/repo", 1);
    source.conversation = async () => {
      throw new Error("GitHub offline");
    };
    now += 120_001;
    // When the refresh fails
    await sync.refresh("example/repo", 1);
    const response = await reads.read("example/repo", 1, "conversation");
    // Then failure is visible beside the last good content
    expect(response).toMatchObject({
      data: { comments: [{ body: "Saved feedback" }] },
      sync: { refreshing: false, error: "GitHub offline" },
    });
  });

  it("failed cold loads do not retry on every browser poll", async () => {
    // Given a failed initial request
    let calls = 0;
    source.conversation = async () => {
      calls++;
      throw new Error("Unavailable");
    };
    await sync.refresh("example/repo", 1);
    // When several tabs poll the missing conversation
    await Promise.all([
      reads.read("example/repo", 1, "conversation"),
      reads.read("example/repo", 1, "conversation"),
    ]);
    await sync.drain();
    // Then the cooldown prevents another remote attempt
    expect(calls).toEqual(1);
  });

  it("marks a review bot's comments read even when moving the threads fails", async () => {
    // Given a PR with a review bot's comment and no line comments
    source.conversation = async () => ({
      ...conversation(),
      comments: [
        {
          id: 1,
          body: "Looks fine",
          user: { login: "greptile-apps[bot]" },
          html_url: "https://github.com/comment/1",
        },
      ],
      inline: [],
    });
    // And GitHub fails while Biff moves the PR's threads to the newest diff
    const failing = {
      refresh: async () => {
        throw new Error("Diff unavailable");
      },
    };
    reads = openReads("me", failing);
    // When Biff refreshes the PR
    await sync.refresh("example/repo", 1);
    // Then the bot's comment is read
    expect((await readDiscussion(storage, scope)).commentReads).toEqual(["general:1"]);
  });

  it("explicit Retry bypasses a failed refresh cooldown", async () => {
    // Given a failed cold load
    source.conversation = async () => {
      throw new Error("Unavailable");
    };
    await sync.refresh("example/repo", 1);
    // And GitHub has recovered
    source.conversation = async () => conversation();
    // When the reader retries
    await reads.read("example/repo", 1, "conversation", true);
    await sync.drain();
    const response = await reads.read("example/repo", 1, "conversation");
    // Then the saved snapshot replaces the failure
    expect(response).toMatchObject({
      sync: { refreshing: false, updatedAt: now },
      data: { comments: [{ body: "Saved feedback" }] },
    });
  });

  it("a failed status read does not withhold a successfully fetched overview", async () => {
    // Given GitHub status is unavailable but the overview is readable
    source.status = async () => {
      throw new Error("Status unavailable");
    };
    // When the background refresh finishes
    await sync.refresh("example/repo", 1);
    const response = await reads.read("example/repo", 1, "overview");
    // Then overview content is available with the independent refresh failure
    expect(response).toMatchObject({
      data: { title: "A saved PR", body: "PR description" },
      sync: { error: "Status unavailable" },
    });
  });

  it("saves a new status for a cached PR when the overview fails", async () => {
    // Given the cache already holds a PR with passing checks
    await sync.refresh("example/repo", 1);
    // And GitHub now reports failing checks but cannot load the overview
    const status = await source.status();
    source.status = async () => ({ ...status, checks: "Failing" });
    source.pullRequest = async () => {
      throw new Error("Overview unavailable");
    };
    // When the reader refreshes the PR
    await sync.refresh("example/repo", 1);
    // Then the cache shows the new checks alongside the overview error
    expect(await reads.read("example/repo", 1, "status")).toMatchObject({
      data: { checks: "Failing" },
      sync: { error: "Overview unavailable" },
    });
  });

  it("a held fetch cannot overwrite an acknowledged edit", async () => {
    // Given a saved comment and an older full fetch held in flight
    await sync.refresh("example/repo", 1);
    const held = Promise.withResolvers<Conversation>();
    const started = Promise.withResolvers<void>();
    source.conversation = () => {
      started.resolve();
      return held.promise;
    };
    const task = sync.refresh("example/repo", 1);
    await started.promise;
    // And the user has successfully edited its canonical text
    updateGitHubMessage(storage.db, scope, 1, "general", "Acknowledged edit");
    // When the older response arrives
    held.resolve(conversation());
    await task;
    const response = await reads.read("example/repo", 1, "conversation");
    // Then the acknowledged edit remains visible
    expect(response.data).toMatchObject({ comments: [{ body: "Acknowledged edit" }] });
  });

  it("a held fetch cannot delete a newly acknowledged publication", async () => {
    // Given a saved conversation and an older complete fetch
    await sync.refresh("example/repo", 1);
    const held = Promise.withResolvers<Conversation>();
    const started = Promise.withResolvers<void>();
    source.conversation = () => {
      started.resolve();
      return held.promise;
    };
    const task = sync.refresh("example/repo", 1);
    await started.promise;
    // And a newer comment has been acknowledged
    saveCommentReceipt(
      storage.db,
      scope,
      {
        id: 4,
        body: "Just published",
        user: { login: "me" },
        html_url: "https://github.com/comment/4",
      },
      "issue_comment",
    );
    // When the response without that comment arrives
    held.resolve(conversation());
    await task;
    // Then the publication remains present in the local read model
    expect(readConversation(storage, scope, "me").comments.map((comment) => comment.body)).toEqual([
      "Saved feedback",
      "Just published",
    ]);
  });

  it("acknowledged thread resolution wins over a held refresh", async () => {
    // Given a complete conversation and a held older refresh
    await sync.refresh("example/repo", 1);
    const held = Promise.withResolvers<Conversation>();
    const started = Promise.withResolvers<void>();
    source.conversation = () => {
      started.resolve();
      return held.promise;
    };
    const task = sync.refresh("example/repo", 1);
    await started.promise;
    // And GitHub has acknowledged resolution
    updateGitHubResolution(
      storage.db,
      scope,
      { id: "thread", resolved: true, canResolve: false, canReopen: true },
      Date.now(),
    );
    // When the older unresolved snapshot arrives
    held.resolve(conversation());
    await task;
    // Then cached readers retain the resolution receipt
    expect(readConversation(storage, scope, "me").inline[0]?.reviewThread).toEqual({
      id: "thread",
      resolved: true,
      canResolve: false,
      canReopen: true,
    });
  });

  it("complete snapshots and refresh errors survive reopening SQLite", async () => {
    // Given an on-disk snapshot followed by an unsuccessful refresh
    const directory = await mkdtemp("/tmp/opencode/biff-pr-reads-");
    await storage.close();
    storage = new Storage(`${directory}/state.sqlite`);
    reads = openReads();
    try {
      await sync.refresh("example/repo", 1);
      source.conversation = async () => {
        throw new Error("Offline");
      };
      await sync.refresh("example/repo", 1);
      // When the server restarts
      await storage.close();
      storage = new Storage(`${directory}/state.sqlite`);
      reads = openReads();
      const response = await reads.read("example/repo", 1, "conversation");
      // Then cached content and its failed-refresh status need no new remote request
      expect(response).toMatchObject({
        data: { comments: [{ body: "Saved feedback" }] },
        sync: { error: "Offline", refreshing: false },
      });
    } finally {
      await sync.drain();
      await storage.close();
      storage = new Storage(":memory:");
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("another account cannot inherit cached thread permissions", async () => {
    // Given cached permissions for the original account
    await sync.refresh("example/repo", 1);
    // And the daemon restarts as another account
    await sync.drain();
    reads = openReads("other");
    const held = Promise.withResolvers<Conversation>();
    source.conversation = () => held.promise;
    try {
      // When the other account reads saved text during revalidation
      const response = await reads.read("example/repo", 1, "conversation");
      // Then the prior account's capabilities are not exposed
      expect(response.data?.inline[0]?.reviewThread).toEqual(undefined);
    } finally {
      held.resolve(conversation());
    }
  });

  it("a PR-page refresh observes an author handoff submitted directly on GitHub", async () => {
    // Given a complete Comment review on the current head
    const discussion = conversation();
    discussion.reviews[0].state = "COMMENTED";
    source.conversation = async () => discussion;
    // When the PR page refreshes without the inbox being open
    await sync.refresh("example/repo", 1);
    // Then that refresh establishes the same durable author handoff
    expect(reviewWaitingStatus(storage.db, scope).waitingOnAuthor).toEqual(true);
  });

  it("a refresh links a published comment to the local message whose publish response was lost", async () => {
    // Given a Biff thread whose message Biff published
    await updateDiscussion(storage, scope, (discussion) => {
      discussion.threads.push(biffThread());
    });
    // And GitHub accepted it, but Biff never saved the response
    source.conversation = async () => published(`Local note\n\n${marker}`);
    // When the PR refreshes
    await sync.refresh("example/repo", 1);
    // Then the local message carries GitHub's receipt
    expect((await readDiscussion(storage, scope)).threads).toMatchObject([
      { id: threadId, messages: [{ id: messageId, published: { id: 2 } }] },
    ]);
  });

  it("repeated refreshes keep one message for a recovered publication", async () => {
    // Given a Biff thread whose lost publication a refresh already recovered
    await updateDiscussion(storage, scope, (discussion) => {
      discussion.threads.push(biffThread());
    });
    source.conversation = async () => published(`Local note\n\n${marker}`);
    await sync.refresh("example/repo", 1);
    // When the PR refreshes again
    await sync.refresh("example/repo", 1);
    // Then the local message is the only copy of the inline comment
    expect(
      storage.db.query("SELECT id FROM review_messages WHERE github_kind='inline_comment'").all(),
    ).toEqual([{ id: messageId }]);
  });

  it("a refresh leaves a message edited after its publication unsent", async () => {
    // Given a local message edited after GitHub accepted its earlier text
    await updateDiscussion(storage, scope, (discussion) => {
      discussion.threads.push(biffThread());
    });
    source.conversation = async () => published(`Earlier note\n\n${marker}`);
    // When the PR refreshes
    await sync.refresh("example/repo", 1);
    // Then the edited text stays local, beside the GitHub thread holding the earlier text
    expect((await readDiscussion(storage, scope)).threads).toMatchObject([
      { id: threadId, messages: [{ body: "Local note" }] },
      { kind: "github", messages: [{ body: "Earlier note", published: { id: 2 } }] },
    ]);
  });

  it("a refresh anchors a new GitHub thread at its original coordinates", async () => {
    // Given a GitHub thread Biff has not seen
    // When the PR refreshes
    await sync.refresh("example/repo", 1);
    // Then the thread is part of the review's discussion, anchored where GitHub placed it
    expect((await readDiscussion(storage, scope)).threads).toMatchObject([
      {
        kind: "github",
        anchor: { path: "src/file.ts", side: "RIGHT", line: 2, commitId: "head" },
        messages: [{ body: "Inline feedback", published: { id: 2 } }],
      },
    ]);
  });

  it("a held fetch cannot bring back a published message deleted through Biff", async () => {
    // Given a Biff thread whose message a refresh linked to its GitHub comment
    await updateDiscussion(storage, scope, (discussion) => {
      discussion.threads.push(biffThread());
    });
    source.conversation = async () => published(`Local note\n\n${marker}`);
    await sync.refresh("example/repo", 1);
    // And an older full fetch, which still has the comment, held in flight
    const held = heldFetch();
    const task = sync.refresh("example/repo", 1);
    await held.started;
    // And the reader deleted the message after GitHub acknowledged it
    await updateDiscussion(storage, scope, (discussion) => {
      editOrDeleteInDiscussion(discussion, discussion.threads[0], messageId);
    });
    // When the older response arrives
    held.release(published(`Local note\n\n${marker}`));
    await task;
    // Then the message stays deleted
    expect((await readDiscussion(storage, scope)).threads).toEqual([]);
  });

  it("a held fetch cannot mark a message published through Biff as deleted", async () => {
    // Given a Biff thread
    await updateDiscussion(storage, scope, (discussion) => {
      discussion.threads.push(biffThread());
    });
    // And a full fetch held in flight, from before the publish, without the comment
    const held = heldFetch();
    const task = sync.refresh("example/repo", 1);
    await held.started;
    // And Biff published the message as comment 4
    await updateDiscussion(storage, scope, (discussion) => {
      discussion.threads[0].messages[0].published = {
        pr: scope,
        id: 4,
        url: "https://github.com/comment/4",
        publishedAt: "now",
      };
    });
    // When the older response arrives
    held.release(conversation());
    await task;
    // Then the published message is still live
    expect((await readDiscussion(storage, scope)).threads[0]?.messages).toMatchObject([
      { id: messageId, published: { id: 4 } },
    ]);
  });

  /** Hold the next conversation fetch until `release`; `started` resolves once it begins. */
  function heldFetch() {
    const response = Promise.withResolvers<Conversation>();
    const started = Promise.withResolvers<void>();
    source.conversation = () => {
      started.resolve();
      return response.promise;
    };
    return { started: started.promise, release: response.resolve };
  }
});

const threadId = "11111111-1111-4111-8111-111111111111";
const messageId = "22222222-2222-4222-8222-222222222222";
const marker = `<!-- biff:${threadId}:${messageId} -->`;

/** A Biff thread on the line that `conversation()`'s inline comment is on. */
function biffThread(): ReviewThread {
  return {
    id: threadId,
    kind: "biff",
    resolved: false,
    humanChangeVersion: 1,
    anchor: {
      path: "src/file.ts",
      side: "RIGHT",
      line: 2,
      endLine: 2,
      commitId: "head",
      excerpt: "code",
    },
    messages: [
      { id: messageId, author: "user", body: "Local note", createdAt: "today", sequence: 1 },
    ],
  };
}

/** The fixture conversation, with its inline comment's body as GitHub stores it. */
function published(body: string): Conversation {
  const discussion = conversation();
  discussion.inline[0].body = body;
  return discussion;
}

/** Keep the external boundary controllable while all persistence and API reads are real. */
function fixture() {
  return {
    overviewAndStatus,
    openPullRequests: async () => [],
    trackedPullRequests: async () => [],
    reviewThreads: async () => [],
    verifiedPrDiff: async () => ({ patch: "", commits: [] }),
    searchPullRequests: async () => [],
    pullRequest: async (): Promise<PullRequest> => ({
      number: 1,
      title: "A saved PR",
      body: "PR description",
      html_url: "https://github.com/example/repo/pull/1",
      state: "open",
      draft: false,
      user: { login: "author" },
      head: { sha: "head", ref: "feature" },
      base: { sha: "base", ref: "main" },
    }),
    status: async (): Promise<PullRequestStatus> => ({
      head: "head",
      reviewDecision: "APPROVED",
      checks: "Passing",
      approvers: ["me"],
      reviewRequested: false,
    }),
    conversation: async (): Promise<Conversation> => conversation(),
  };
}

/** Include remote-only coordinates and capabilities that the old event-only cache could not render. */
function conversation(): Conversation {
  return {
    comments: [
      {
        id: 1,
        body: "Saved feedback",
        user: { login: "bot", type: "Bot" },
        html_url: "https://github.com/comment/1",
      },
    ],
    inline: [
      {
        id: 2,
        body: "Inline feedback",
        user: { login: "me" },
        html_url: "https://github.com/comment/2",
        path: "src/file.ts",
        line: 3,
        original_line: 2,
        side: "RIGHT",
        commit_id: "head",
        reviewThread: { id: "thread", resolved: false, canResolve: true, canReopen: true },
      },
    ],
    reviews: [
      {
        id: 3,
        body: "Looks good",
        user: { login: "me" },
        html_url: "https://github.com/review/3",
        state: "APPROVED",
        commit_id: "head",
        submitted_at: "2026-11-06T12:00:00Z",
      },
    ],
    viewer: "me",
  };
}
