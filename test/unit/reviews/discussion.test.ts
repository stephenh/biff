import { refreshConversation } from "../../../src/server/prs/conversationImport";
import { readConversation } from "../../../src/server/prs/prConversation";
import { commitAt, FakeGitHub } from "../../fakes/FakeGitHub";
import { readDiscussion, updateDiscussion } from "../../../src/server/reviews/reviewThreads";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createApi } from "../../../src/server/daemon/api";
import { runCommand } from "../../../src/server/daemon/commands";
import { Storage } from "../../../src/server/database/storage";
import type { Discussion } from "../../../src/shared/reviews/reviewThreads";
import type { AgentSession } from "../../../src/shared/agentSessions/agentSessions";
import type { GitHubComment } from "../../../src/shared/reviews/githubComments";
import type { LocalSnapshot } from "../../../src/shared/workingCopies/workingCopies";
import { createTwoFilesPatch } from "diff";
import { apiClient } from "../../support/apiClient";
import type { WorkingCopyReviewRef } from "../../../src/shared/reviews/reviews";
import { stopServices, type Services } from "../../../src/server/daemon/services";
import { testServices } from "../../support/testServices";

describe("discussion", () => {
  let directory: string;
  let storage: Storage;
  let services: Services;
  let api: ReturnType<typeof createApi>;
  let snapshot: LocalSnapshot;
  let local: WorkingCopyReviewRef;
  let github: FakeGitHub;
  let remoteHead: string;
  let remoteOld: string;
  let remoteBase: string;
  let loseResponse: boolean;
  let rejectChanges: boolean;
  let rejectResolution: boolean;
  let publicationGate: Promise<void> | undefined;
  let publicationStarted: (() => void) | undefined;
  const oldText = "const first = 1;\nconst second = 2;\n";
  const newText = "const first = 10;\nconst second = 20;\n";
  const pr = { repo: "example/project", number: 12 };
  const alias = "example/project/12";

  beforeEach(async () => {
    directory = await mkdtemp("/tmp/opencode/biff-discussion-");
    await runCommand(["jj", "git", "init"], { cwd: directory });
    await writeFile(`${directory}/file.ts`, oldText);
    await runCommand(["jj", "bookmark", "create", "main"], { cwd: directory });
    await runCommand(["jj", "config", "set", "--repo", 'revset-aliases."trunk()"', "main"], {
      cwd: directory,
    });
    await runCommand(["jj", "new"], { cwd: directory });
    await writeFile(`${directory}/file.ts`, newText);
    await runCommand(["jj", "bookmark", "create", "feature"], { cwd: directory });
    storage = new Storage(`${directory}/.jj/biff.sqlite`);
    github = new FakeGitHub();
    // Each test publishes onto an empty PR, so its comments are 1, 2 and so on.
    github.nextId = 1;
    services = testServices(storage, github);
    const workingCopy = await services.workingCopies.add(directory);
    api = createApi(services);
    snapshot = await client().workingCopies.openDiff.query({
      id: workingCopy.id,
      bookmark: "feature",
    });
    local = { workingCopy: workingCopy.id, id: snapshot.reviewKey! };
    loseResponse = false;
    rejectChanges = false;
    rejectResolution = false;
    publicationGate = undefined;
    publicationStarted = undefined;
    github.open(alias, { title: "Test PR", changedFiles: 1 });
    moveRemote({
      head: snapshot.selected.commit_id,
      base: snapshot.base!.commit_id,
      old: oldText,
    });
    holdGitHubWrites();
  });

  afterEach(async () => {
    await stopServices(services);
    await rm(directory, { recursive: true, force: true });
  });

  /**
   * Move the PR on GitHub to `head` and `base`, with `old` as the file's text at the base.
   *
   * The head's file text is always `newText`, so only the old side of the diff changes with `old`.
   */
  function moveRemote(changes: { head?: string; base?: string; old?: string }) {
    const remote = github.pr(alias);
    // GitHub can still compare the old commits after a push.
    remote.comparisons[`${remoteBase}...${remoteHead}`] = remote.patch;
    remoteHead = changes.head ?? remoteHead;
    remoteBase = changes.base ?? remoteBase;
    remoteOld = changes.old ?? remoteOld;
    remote.activity.head = remoteHead;
    remote.base = remoteBase;
    remote.commits = [commitAt(remoteHead)];
    remote.patch = createTwoFilesPatch("file.ts", "file.ts", remoteOld, newText);
    remote.files = {
      [remoteBase]: { "file.ts": remoteOld },
      [remoteHead]: { "file.ts": newText },
    };
  }

  /**
   * Let tests hold, lose or reject GitHub's answers to writes.
   *
   * A held or lost comment publication still reaches GitHub first, as when a response is lost
   * after GitHub accepted it.
   */
  function holdGitHubWrites() {
    const postInline = github.postInlineComment.bind(github);
    const postComment = github.postComment.bind(github);
    const edit = github.editOwnComment.bind(github);
    const remove = github.deleteOwnComment.bind(github);
    const resolve = github.setThreadResolved.bind(github);
    github.postInlineComment = async (...args) => answer(await postInline(...args));
    github.postComment = async (...args) => answer(await postComment(...args));
    github.editOwnComment = async (...args) => {
      if (rejectChanges) throw new Error("GitHub rejected this comment change");
      return edit(...args);
    };
    github.deleteOwnComment = async (...args) => {
      if (rejectChanges) throw new Error("GitHub rejected this comment change");
      return remove(...args);
    };
    github.setThreadResolved = async (...args) => {
      if (rejectResolution) throw new Error("GitHub rejected thread resolution");
      return resolve(...args);
    };

    /** Wait at the publication gate, then lose the answer once if the test asked to. */
    async function answer(comment: GitHubComment): Promise<GitHubComment> {
      publicationStarted?.();
      await publicationGate;
      if (loseResponse) {
        loseResponse = false;
        throw new Error("Connection lost after GitHub accepted the comment");
      }
      return comment;
    }
  }

  /** The PR's line comments and replies on GitHub. */
  function published(): GitHubComment[] {
    return github.pr(alias).published.inline;
  }

  /** Whether GitHub's first review thread is resolved. */
  function threadResolved(): boolean {
    return github.pr(alias).threads[0]?.isResolved ?? false;
  }

  /** The typed client the browser uses, sending real HTTP requests into this fixture's API. */
  function client() {
    return apiClient(api);
  }

  /** Create a local ranged note on an immutable bookmark snapshot. */
  async function comment(): Promise<Discussion> {
    return client().review.createThread.mutate({
      submissionId: crypto.randomUUID(),
      review: local,
      path: "file.ts",
      line: 1,
      endLine: 2,
      side: "RIGHT",
      commitId: snapshot.selected.commit_id,
      baseCommitId: snapshot.base!.commit_id,
      body: "Please explain these values.",
    });
  }

  test("local comments survive a daemon restart", async () => {
    // Given a locally saved comment
    await comment();

    // When the durable store is reopened
    const restored = await readDiscussion(
      storage,
      `jj/${snapshot.workingCopy.id}/${snapshot.reviewKey}`,
    );

    // Then its original snapshot and body are retained
    expect(restored.threads).toMatchObject([
      {
        anchor: {
          commitId: snapshot.selected.commit_id,
          baseCommitId: snapshot.base!.commit_id,
          line: 1,
          endLine: 2,
        },
        messages: [{ body: "Please explain these values." }],
      },
    ]);
  });

  test("opening the matching PR shares comments without publishing them", async () => {
    // Given an unpublished local comment
    await comment();

    // When the matching PR establishes its automatic association
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });

    // Then GitHub receives no writes
    expect(published()).toEqual([]);
  });

  test("the PR view reads the same durable Biff thread", async () => {
    // Given a local comment before the PR is opened
    const localDiscussion = await comment();

    // When opening its PR and reading its local discussion
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });
    const discussion = await client().review.discussion.query({ review: pr });

    // Then both views address exactly the same thread
    expect(discussion.threads).toMatchObject(localDiscussion.threads);
  });

  test("explicit publication records a GitHub receipt for the exact message", async () => {
    // Given a Biff thread on a linked PR
    const discussion = await comment();
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });

    // When the user explicitly publishes it
    const result = await client().review.publishThread.mutate({
      review: local,
      threadId: discussion.threads[0].id,
    });

    // Then its message is visibly published, with a durable link
    expect(result.threads[0].messages[0].published).toMatchObject({
      pr: "example/project/12",
      id: 1,
      url: "https://github.com/example/project/pull/12#discussion_r1",
    });
  });

  test("publication preserves the selected line range", async () => {
    // Given a two-line local comment
    const discussion = await comment();
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });

    // When publishing the thread
    await client().review.publishThread.mutate({
      review: local,
      threadId: discussion.threads[0].id,
    });

    // Then GitHub receives the complete range on the correct side
    expect(published()[0]).toMatchObject({
      path: "file.ts",
      start_line: 1,
      start_side: "RIGHT",
      line: 2,
      side: "RIGHT",
    });
  });

  test("new replies to a published thread remain local", async () => {
    // Given a published root comment
    const discussion = await comment();
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });
    await client().review.publishThread.mutate({
      review: local,
      threadId: discussion.threads[0].id,
    });

    // When saving another reply locally
    const result = await client().review.replyToThread.mutate({
      submissionId: crypto.randomUUID(),
      review: local,
      threadId: discussion.threads[0].id,
      body: "Also consider zero.",
    });

    // Then the new reply has no publication receipt
    expect(result.threads[0].messages[1].published).toBeUndefined();
  });

  test("a lost publication response fails the publish", async () => {
    // Given a publication whose GitHub response will be lost
    const discussion = await comment();
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });
    loseResponse = true;

    // When publishing the comment
    const result = client().review.publishThread.mutate({
      review: local,
      threadId: discussion.threads[0].id,
    });

    // Then the browser sees a failure it can retry
    await expect(result).rejects.toThrow("Connection lost after GitHub accepted the comment");
  });

  test("retrying an interrupted publication does not duplicate the GitHub comment", async () => {
    // Given a comment accepted by GitHub whose response was lost
    const discussion = await comment();
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });
    loseResponse = true;
    await client()
      .review.publishThread.mutate({ review: local, threadId: discussion.threads[0].id })
      .catch(() => {});

    // When the user retries publication
    await client().review.publishThread.mutate({
      review: pr,
      threadId: discussion.threads[0].id,
    });

    // Then the existing remote comment is recovered rather than reposted
    expect(published()).toHaveLength(1);
  });

  test("an unchanged hunk remains publishable after the head changes", async () => {
    // Given a Biff thread and a PR that has moved to another commit
    const discussion = await comment();
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });
    moveRemote({ head: "a".repeat(40) });

    // When publishing the old thread
    await client().review.publishThread.mutate({
      review: local,
      threadId: discussion.threads[0].id,
    });

    // Then the comment is published against the new head rather than the original commit
    expect(published()).toMatchObject([{ commit_id: remoteHead, line: 2 }]);
  });

  test("a different PR base still receives a comment whose lines are unchanged", async () => {
    // Given identical head content but different old-side source on the PR
    const discussion = await comment();
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });
    moveRemote({ old: "Different base contents\n", base: "d".repeat(40) });

    // When publishing the local snapshot's comment
    await client().review.publishThread.mutate({
      review: local,
      threadId: discussion.threads[0].id,
    });

    // Then the comment recovers onto the same unchanged lines, because only the old side moved
    expect(published()).toMatchObject([{ path: "file.ts", side: "RIGHT", start_line: 1, line: 2 }]);
  });

  test("an attached agent receives comments saved through the ordinary bookmark endpoint", async () => {
    // Given an agent attached to the same bookmark review
    const session = await client().agentSessions.start.mutate({
      path: directory,
      bookmark: "feature",
      agentSession: "agent-session",
    });

    // When a user saves a comment without an agent-session URL
    await comment();
    const feedback = await client().agentSessions.wait.query({ id: session.id });

    // Then the agent receives that durable user message
    expect(feedback.threads[0].messages.map((message) => message.body)).toEqual([
      "Please explain these values.",
    ]);
  });

  test("agent replies are shared with the bookmark", async () => {
    // Given a shared comment and an attached agent
    const discussion = await comment();
    const session = await client().agentSessions.start.mutate({
      path: directory,
      bookmark: "feature",
      agentSession: "agent-session",
    });

    // When the agent replies through its existing protocol
    await client().agentSessions.reply.mutate({
      submissionId: crypto.randomUUID(),
      id: session.id,
      threadId: discussion.threads[0].id,
      body: "These values cover the boundary.",
    });
    const result = await client().review.discussion.query({ review: local });

    // Then the ordinary bookmark view receives the local agent reply
    expect(result.threads[0].messages[1]).toMatchObject({
      author: "agent",
      body: "These values cover the boundary.",
    });
  });

  test("starting another review of a bookmark does not inherit old threads", async () => {
    // Given a comment in the current review
    await comment();

    // When the bookmark starts a new review
    await client().workingCopies.startReview.mutate({
      id: snapshot.workingCopy.id,
      bookmark: "feature",
    });
    const next = await client().workingCopies.openDiff.query({
      id: snapshot.workingCopy.id,
      bookmark: "feature",
    });
    const discussion = await client().review.discussion.query({
      review: { workingCopy: snapshot.workingCopy.id, id: next.reviewKey! },
    });

    // Then the new work has its own empty discussion
    expect(discussion.threads).toEqual([]);
  });

  test("an agent reply does not inherit the root comment's publication status", async () => {
    // Given a published Biff thread with an attached agent
    const discussion = await comment();
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });
    await client().review.publishThread.mutate({
      review: local,
      threadId: discussion.threads[0].id,
    });
    const session = await client().agentSessions.start.mutate({
      path: directory,
      bookmark: "feature",
      agentSession: "agent-session",
    });

    // When the agent replies to the published root
    await client().agentSessions.reply.mutate({
      submissionId: crypto.randomUUID(),
      id: session.id,
      threadId: discussion.threads[0].id,
      body: "Fixed locally.",
    });
    const result = await client().review.discussion.query({ review: local });

    // Then its new reply is still local
    expect(result.threads[0].messages[1].published).toBeUndefined();
  });

  test("publishing a new reply reuses the already-published root", async () => {
    // Given a published root and a saved local reply
    const discussion = await comment();
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });
    await client().review.publishThread.mutate({
      review: local,
      threadId: discussion.threads[0].id,
    });
    await client().review.replyToThread.mutate({
      submissionId: crypto.randomUUID(),
      review: local,
      threadId: discussion.threads[0].id,
      body: "A second note.",
    });

    // When publishing the remaining local message
    await client().review.publishThread.mutate({
      review: local,
      threadId: discussion.threads[0].id,
    });

    // Then the new remote comment is a reply to the original root
    expect(published()[1].in_reply_to_id).toBe(1);
  });

  test("two tabs publishing the same thread create only one GitHub comment", async () => {
    // Given one Biff thread visible in both linked views
    const discussion = await comment();
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });
    const threadId = discussion.threads[0].id;

    // When both tabs publish concurrently
    await Promise.all([
      client().review.publishThread.mutate({ review: local, threadId }),
      client().review.publishThread.mutate({ review: pr, threadId }),
    ]);

    // Then serialized receipt checks prevent duplicate publication
    expect(published()).toHaveLength(1);
  });

  test("a reply saved during publication is not added to the outgoing batch", async () => {
    // Given a linked thread whose GitHub write is in flight
    const discussion = await comment();
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    publicationStarted = started.resolve;
    publicationGate = release.promise;
    const publishing = client().review.publishThread.mutate({
      review: local,
      threadId: discussion.threads[0].id,
    });
    await started.promise;

    // When another local reply arrives before the remote request finishes
    const replying = client().review.replyToThread.mutate({
      submissionId: crypto.randomUUID(),
      review: local,
      threadId: discussion.threads[0].id,
      body: "Keep this new reply local.",
    });
    release.resolve();
    await Promise.all([publishing, replying]);
    const result = await client().review.discussion.query({ review: local });

    // Then only the original message was published
    expect(result.threads[0].messages[1].published).toBeUndefined();
  });

  test("comments saved locally from the PR view appear in its bookmark review", async () => {
    // Given an automatically associated PR and bookmark
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });

    // When saving a PR-side comment locally
    await client().review.createThread.mutate({
      submissionId: crypto.randomUUID(),
      review: pr,
      path: "file.ts",
      line: 1,
      side: "RIGHT",
      commitId: remoteHead,
      baseCommitId: snapshot.base!.commit_id,
      body: "A local PR-side note.",
    });
    const discussion = await client().review.discussion.query({ review: local });

    // Then the bookmark sees the same note
    expect(discussion.threads[0].messages[0].body).toBe("A local PR-side note.");
  });

  test("editing a local comment updates the shared PR discussion", async () => {
    // Given a linked local comment
    const discussion = await comment();
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });
    const thread = discussion.threads[0];

    // When the user edits the local message
    await client().review.editOrDeleteMessage.mutate({
      review: local,
      action: "edit",
      threadId: thread.id,
      messageId: thread.messages[0].id,
      body: "Updated explanation.",
    });
    const saved = await client().review.discussion.query({ review: pr });

    // Then the linked PR view sees the edited body
    expect(saved.threads[0].messages[0].body).toBe("Updated explanation.");
  });

  test("editing a comment wakes the attached agent with the revised message", async () => {
    // Given an agent that has already seen a user comment
    const discussion = await comment();
    const thread = discussion.threads[0];
    const session = await client().agentSessions.start.mutate({
      path: directory,
      bookmark: "feature",
      agentSession: "agent-session",
    });

    // When that comment is edited
    await client().review.editOrDeleteMessage.mutate({
      review: local,
      action: "edit",
      threadId: thread.id,
      messageId: thread.messages[0].id,
      body: "Changed request.",
    });
    const updated = await client().agentSessions.get.query({ id: session.id });

    // Then the revised message advances the agent's feedback cursor
    expect(updated.humanChangeVersion).toBeGreaterThan(session.humanChangeVersion);
  });

  test("deleting the last local comment wakes the attached agent", async () => {
    // Given a local comment also visible to an agent
    const discussion = await comment();
    const thread = discussion.threads[0];
    const session = await client().agentSessions.start.mutate({
      path: directory,
      bookmark: "feature",
      agentSession: "agent-session",
    });

    // When the user deletes it, and with it the thread
    await client().review.editOrDeleteMessage.mutate({
      review: local,
      action: "delete",
      threadId: thread.id,
      messageId: thread.messages[0].id,
    });
    const updated = await client().agentSessions.get.query({ id: session.id });

    // Then the deletion is new feedback for the agent
    expect(updated.humanChangeVersion).toBeGreaterThan(session.humanChangeVersion);
  });

  test("editing a published local message updates GitHub and preserves its receipt marker", async () => {
    // Given a published Biff comment
    const discussion = await comment();
    const thread = discussion.threads[0];
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });
    await client().review.publishThread.mutate({ review: local, threadId: thread.id });

    // When the user edits it
    await client().review.editOrDeleteMessage.mutate({
      review: local,
      action: "edit",
      threadId: thread.id,
      messageId: thread.messages[0].id,
      body: "Updated on GitHub.",
    });

    // Then the remote comment has the revised text and original recovery marker
    expect(published()[0].body).toBe(
      `Updated on GitHub.\n\n<!-- biff:${thread.id}:${thread.messages[0].id} -->`,
    );
  });

  test("deleting a published comment through the PR also removes its local copy", async () => {
    // Given a published local comment
    const discussion = await comment();
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });
    await client().review.publishThread.mutate({
      review: local,
      threadId: discussion.threads[0].id,
    });

    // When deleting it through the GitHub discussion endpoint
    await apiClient(api).pr.editOrDeleteComment.mutate({
      pr: { repo: "example/project", number: 12 },
      id: published()[0].id,
      kind: "inline",
      action: "delete",
    });
    const saved = await client().review.discussion.query({ review: local });

    // Then the durable discussion no longer contains the deleted message
    expect(saved.threads).toEqual([]);
  });

  test("a rejected GitHub edit leaves the saved local body intact", async () => {
    // Given a published comment whose author permissions no longer allow editing
    const discussion = await comment();
    const thread = discussion.threads[0];
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });
    await client().review.publishThread.mutate({ review: local, threadId: thread.id });
    rejectChanges = true;

    // When the edit fails
    try {
      await client().review.editOrDeleteMessage.mutate({
        review: local,
        action: "edit",
        threadId: thread.id,
        messageId: thread.messages[0].id,
        body: "Rejected edit.",
      });
    } catch {
      /* Inspect the persisted state after failure. */
    }
    const saved = await client().review.discussion.query({ review: local });

    // Then the local copy retains the last successfully saved body
    expect(saved.threads[0].messages[0].body).toBe("Please explain these values.");
  });

  test("resolving a published Biff thread also resolves it on GitHub", async () => {
    // Given a published Biff thread
    const discussion = await comment();
    const thread = discussion.threads[0];
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });
    await client().review.publishThread.mutate({ review: local, threadId: thread.id });

    // When resolving it from the local discussion
    await client().review.resolveBiffThread.mutate({
      review: local,
      threadId: thread.id,
      resolved: true,
      keys: thread.messages.map((message) => `local:${message.id}`),
    });

    // Then GitHub's actual thread is resolved
    expect(threadResolved()).toBe(true);
  });

  test("resolving a GitHub thread updates its durable Biff copy", async () => {
    // Given a published Biff thread
    const discussion = await comment();
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });
    await client().review.publishThread.mutate({
      review: local,
      threadId: discussion.threads[0].id,
    });

    // When resolving it through the GitHub thread endpoint
    await apiClient(api).pr.resolveThread.mutate({
      pr: { repo: "example/project", number: 12 },
      id: "PRRT_1",
      resolved: true,
      keys: [],
    });
    const saved = await client().review.discussion.query({ review: local });

    // Then the linked local discussion agrees with GitHub
    expect(saved.threads[0].resolved).toBe(true);
  });
  test("local discussion rejects editing an agent message", async () => {
    // Given a shared thread with an agent reply
    const discussion = await comment();
    const session = await client().agentSessions.start.mutate({
      path: directory,
      bookmark: "feature",
      agentSession: "agent-session",
    });
    await client().agentSessions.reply.mutate({
      submissionId: crypto.randomUUID(),
      id: session.id,
      threadId: discussion.threads[0].id,
      body: "Agent answer",
    });
    const current = await client().review.discussion.query({ review: local });

    // When the user attempts to edit that reply
    const result = client().review.editOrDeleteMessage.mutate({
      review: local,
      action: "edit",
      threadId: current.threads[0].id,
      messageId: current.threads[0].messages[1].id,
      body: "Replacement",
    });

    // Then ownership is enforced at the API boundary
    await expect(result).rejects.toThrow("You can only change your own comments.");
  });

  test("local discussion rejects deleting an agent message", async () => {
    // Given a shared thread with an agent reply
    const discussion = await comment();
    const session = await client().agentSessions.start.mutate({
      path: directory,
      bookmark: "feature",
      agentSession: "agent-session",
    });
    await client().agentSessions.reply.mutate({
      submissionId: crypto.randomUUID(),
      id: session.id,
      threadId: discussion.threads[0].id,
      body: "Agent answer",
    });
    const current = await client().review.discussion.query({ review: local });

    // When the user attempts to delete that reply
    const result = client().review.editOrDeleteMessage.mutate({
      review: local,
      action: "delete",
      threadId: current.threads[0].id,
      messageId: current.threads[0].messages[1].id,
    });

    // Then ownership is enforced for deletion too
    await expect(result).rejects.toThrow("You can only change your own comments.");
  });
  test("resolving a Biff thread persists only its displayed message receipts", async () => {
    // Given a displayed Biff thread followed by a newly arrived agent reply
    const initial = await comment();
    const thread = initial.threads[0];
    const keys = thread.messages.map((message) => `local:${message.id}`);
    await updateDiscussion(
      storage,
      `jj/${snapshot.workingCopy.id}/${snapshot.reviewKey}`,
      (discussion) => {
        discussion.threads[0].messages.push({
          id: "late-reply",
          author: "agent",
          body: "New reply",
          createdAt: new Date().toISOString(),
          sequence: 2,
        });
      },
    );

    // When the reader resolves the displayed snapshot without a separate read mutation
    await client().review.resolveBiffThread.mutate({
      review: local,
      threadId: thread.id,
      resolved: true,
      keys,
    });

    // Then the late reply has no receipt
    expect((await client().review.discussion.query({ review: local })).commentReads).toEqual(keys);
  });
  test("agent-session resolution updates the published GitHub thread", async () => {
    // Given a published thread shared with an agent session
    const session = await publishedSession();

    // When the agent resolves it through the session API
    await client().agentSessions.resolve.mutate({
      id: session.id,
      threadId: session.threads[0].id,
      resolved: true,
    });

    // Then GitHub agrees with the requested resolution
    expect(threadResolved()).toBe(true);
  });

  test.each(["reader", "agent"])(
    "the %s reopening updates the published GitHub thread",
    async (entry) => {
      // Given a published thread the reader resolved
      const session = await publishedSession();
      const threadId = session.threads[0].id;
      await client().review.resolveBiffThread.mutate({
        review: local,
        threadId,
        resolved: true,
        keys: [],
      });

      // When either the reader or the agent reopens that thread
      if (entry === "reader")
        await client().review.resolveBiffThread.mutate({
          review: local,
          threadId,
          resolved: false,
          keys: [],
        });
      else
        await client().agentSessions.resolve.mutate({ id: session.id, threadId, resolved: false });

      // Then GitHub is reopened in either case
      expect(threadResolved()).toBe(false);
    },
  );

  test("agent resolution does not acknowledge human messages", async () => {
    // Given a published thread with unread messages
    const session = await publishedSession();
    const thread = session.threads[0];

    // When an agent resolves it
    await client().agentSessions.resolve.mutate({
      id: session.id,
      threadId: thread.id,
      resolved: true,
    });

    // Then no human read receipts are created
    expect((await client().review.discussion.query({ review: local })).commentReads).toEqual([]);
  });

  test("failed session resolution leaves the shared thread unresolved", async () => {
    // Given a published thread whose remote resolution will fail
    const session = await publishedSession();
    rejectResolution = true;

    // When the agent attempts resolution
    await client()
      .agentSessions.resolve.mutate({
        id: session.id,
        threadId: session.threads[0].id,
        resolved: true,
      })
      .catch(() => {});

    // Then the durable discussion retains the last acknowledged resolution
    expect((await client().review.discussion.query({ review: local })).threads[0].resolved).toBe(
      false,
    );
  });

  test("a failed resolution of a published Biff thread leaves messages unread", async () => {
    // Given a published thread whose remote resolution will fail
    const session = await publishedSession();
    rejectResolution = true;

    // When the reader attempts to resolve and acknowledge its messages
    await client()
      .review.resolveBiffThread.mutate({
        review: local,
        threadId: session.threads[0].id,
        resolved: true,
        keys: session.threads[0].messages.map((message) => `local:${message.id}`),
      })
      .catch(() => {});

    // Then no read receipts are committed
    expect((await client().review.discussion.query({ review: local })).commentReads).toEqual([]);
  });

  test("deleting a published local message removes it from GitHub", async () => {
    // Given a published thread with one message
    const session = await publishedSession();
    const thread = session.threads[0];

    // When the reader deletes that message
    await client().review.editOrDeleteMessage.mutate({
      review: local,
      action: "delete",
      threadId: thread.id,
      messageId: thread.messages[0].id,
    });

    // Then GitHub no longer contains the published message
    expect(published()).toEqual([]);
  });

  test("a rejected edit of a published message preserves the local message", async () => {
    // Given a published message whose GitHub edit will fail
    const session = await publishedSession();
    const thread = session.threads[0];
    rejectChanges = true;

    // When the reader attempts an edit
    await client()
      .review.editOrDeleteMessage.mutate({
        review: local,
        action: "edit",
        threadId: thread.id,
        messageId: thread.messages[0].id,
        body: "Rejected edit",
      })
      .catch(() => {});

    // Then the canonical message retains its original body
    expect(
      (await client().review.discussion.query({ review: local })).threads[0].messages[0].body,
    ).toBe(thread.messages[0].body);
  });

  test("default agent reviews receive working-copy comments above a feature bookmark after refresh", async () => {
    // Given working-copy edits above a feature bookmark and the browser's explicit WIP view
    await runCommand(["jj", "new"], { cwd: directory });
    await writeFile(`${directory}/file.ts`, "const first = 30;\nconst second = 40;\n");
    snapshot = await client().workingCopies.openDiff.query({
      id: snapshot.workingCopy.id,
      bookmark: "",
    });
    local = { workingCopy: snapshot.workingCopy.id, id: snapshot.reviewKey! };
    // And a comment posted before the agent starts its default review
    const discussion = await comment();

    // When the agent opens and refreshes that review
    const session = await client().agentSessions.start.mutate({
      path: directory,
      agentSession: "wip-agent",
    });
    const refreshed = await client().agentSessions.refresh.mutate({ id: session.id });

    // Then the browser's comment is available for delivery in the same discussion
    expect(refreshed).toMatchObject({
      reviewId: snapshot.identity!.id,
      acknowledged: 0,
      humanChangeVersion: 1,
      threads: [
        { id: discussion.threads[0].id, messages: [{ body: "Please explain these values." }] },
      ],
    });
  });

  test("a retried local comment with its submission ID saves one thread", async () => {
    // Given a local comment whose response was lost
    const submissionId = "20000000-0000-4000-8000-000000000001";
    const input = {
      review: local,
      path: "file.ts",
      line: 1,
      side: "RIGHT" as const,
      commitId: snapshot.selected.commit_id,
      baseCommitId: snapshot.base!.commit_id,
      body: "Saved once",
      submissionId,
    };
    await client().review.createThread.mutate(input);

    // When the browser retries it with the same submission ID
    const retried = await client().review.createThread.mutate(input);

    // Then the discussion holds one thread, whose message carries that ID
    expect(retried.threads.map((thread) => thread.messages.map((message) => message.id))).toEqual([
      [submissionId],
    ]);
  });

  test("a retried PR comment is recognized after the PR moves on", async () => {
    // Given a saved comment on the PR's current comparison
    await client().pr.openDiff.query({ pr });
    const input = {
      review: pr,
      path: "file.ts",
      line: 1,
      side: "RIGHT" as const,
      commitId: remoteHead,
      baseCommitId: remoteBase,
      body: "Saved before the push",
      submissionId: "20000000-0000-4000-8000-000000000002",
    };
    await client().review.createThread.mutate(input);
    // And a push that moves the PR's head
    moveRemote({ head: "f".repeat(40) });

    // When the browser retries the comment
    const retried = await client().review.createThread.mutate(input);

    // Then the retry returns the saved thread instead of rejecting the old comparison
    expect(retried.threads.map((thread) => thread.messages[0].body)).toEqual([
      "Saved before the push",
    ]);
  });

  test("a retried local reply with its submission ID adds one message", async () => {
    // Given a reply whose response was lost
    const discussion = await comment();
    const reply = {
      review: local,
      threadId: discussion.threads[0].id,
      body: "Replied once",
      submissionId: "20000000-0000-4000-8000-000000000003",
    };
    await client().review.replyToThread.mutate(reply);

    // When the browser retries it
    const retried = await client().review.replyToThread.mutate(reply);

    // Then the thread holds the comment and one reply
    expect(retried.threads[0].messages.map((message) => message.body)).toEqual([
      "Please explain these values.",
      "Replied once",
    ]);
  });

  test("a submission ID that names another comment is rejected", async () => {
    // Given two threads, the first started with a known submission ID
    const submissionId = "20000000-0000-4000-8000-000000000004";
    await client().review.createThread.mutate({
      review: local,
      path: "file.ts",
      line: 1,
      side: "RIGHT",
      commitId: snapshot.selected.commit_id,
      baseCommitId: snapshot.base!.commit_id,
      body: "First thread",
      submissionId,
    });
    const second = await comment();

    // When a reply to the second thread reuses that ID
    const reply = client().review.replyToThread.mutate({
      review: local,
      threadId: second.threads[1].id,
      body: "Not a retry",
      submissionId,
    });

    // Then it is rejected rather than treated as already saved
    await expect(reply).rejects.toThrow("This submission ID belongs to another comment.");
  });

  test("a retried agent reply adds no message and wakes nobody", async () => {
    // Given an agent's reply whose response was lost
    const session = await publishedSession();
    const reply = {
      id: session.id,
      threadId: session.threads[0].id,
      body: "Agent replied once",
      submissionId: "20000000-0000-4000-8000-000000000006",
    };
    const first = await client().agentSessions.reply.mutate(reply);

    // When the agent retries it
    const retried = await client().agentSessions.reply.mutate(reply);

    // Then the session is unchanged, including its delivery sequence
    expect(retried).toEqual(first);
  });

  test("an agent reply that arrives after the reader loaded a thread stays unread when they resolve it", async () => {
    // Given the reader has loaded a thread with one message
    const loaded = await comment();
    const thread = loaded.threads[0];
    const session = await client().agentSessions.start.mutate({
      path: directory,
      bookmark: "feature",
      agentSession: "agent-session",
    });
    // And the agent replies before the reader acts
    await client().agentSessions.reply.mutate({
      id: session.id,
      threadId: thread.id,
      body: "Is this what you meant?",
      submissionId: "20000000-0000-4000-8000-000000000007",
    });

    // When the reader resolves the thread as they loaded it
    await client().review.resolveBiffThread.mutate({
      review: local,
      threadId: thread.id,
      resolved: true,
      keys: thread.messages.map((message) => `local:${message.id}`),
    });

    // Then only the message they saw is read
    expect((await client().review.discussion.query({ review: local })).commentReads).toEqual([
      `local:${thread.messages[0].id}`,
    ]);
  });

  test("a failed publication leaves its message local", async () => {
    // Given a Biff thread whose publish GitHub accepted without Biff hearing back
    const discussion = await comment();
    await client().pr.openDiff.query({ pr });
    loseResponse = true;
    await client()
      .review.publishThread.mutate({ review: local, threadId: discussion.threads[0].id })
      .catch(() => {});

    // When reading the discussion
    const saved = await client().review.discussion.query({ review: local });

    // Then the message has no receipt, because nothing was saved
    expect(saved.threads[0].messages[0].published).toBeUndefined();
  });

  test("a conversation refresh links a comment whose publish response was lost", async () => {
    // Given a Biff thread whose publish GitHub accepted without Biff hearing back
    const discussion = await comment();
    await client().pr.openDiff.query({ pr });
    loseResponse = true;
    await client()
      .review.publishThread.mutate({ review: local, threadId: discussion.threads[0].id })
      .catch(() => {});

    // When the PR's conversation refreshes
    await refreshConversation(
      services.storage,
      services.github,
      services.threadSync,
      "example/project",
      12,
    );
    const saved = await client().review.discussion.query({ review: local });

    // Then the local message carries GitHub's receipt
    expect(saved.threads[0].messages[0].published).toMatchObject({ id: 1 });
  });

  test("a message edited after a lost publish is posted again with its new text", async () => {
    // Given a local message whose publish GitHub accepted without Biff hearing back
    const discussion = await comment();
    const thread = discussion.threads[0];
    await client().pr.openDiff.query({ pr });
    loseResponse = true;
    await client()
      .review.publishThread.mutate({ review: local, threadId: thread.id })
      .catch(() => {});
    // And the reader then edits the still-local message
    await client().review.editOrDeleteMessage.mutate({
      review: local,
      action: "edit",
      threadId: thread.id,
      messageId: thread.messages[0].id,
      body: "Edited after the lost publish.",
    });

    // When the reader publishes again
    await client().review.publishThread.mutate({ review: local, threadId: thread.id });

    // Then GitHub also receives the edited text, rather than Biff claiming the older comment
    expect(published().map((entry) => entry.body)).toEqual([
      `Please explain these values.\n\n<!-- biff:${thread.id}:${thread.messages[0].id} -->`,
      `Edited after the lost publish.\n\n<!-- biff:${thread.id}:${thread.messages[0].id} -->`,
    ]);
  });

  test("the PR conversation leaves a published Biff thread to the local discussion", async () => {
    // Given a published Biff thread
    const discussion = await comment();
    await client().pr.openDiff.query({ pr });
    await client().review.publishThread.mutate({
      review: local,
      threadId: discussion.threads[0].id,
    });
    // And the PR's conversation imports the published GitHub comment
    await refreshConversation(
      services.storage,
      services.github,
      services.threadSync,
      "example/project",
      12,
    );

    // When reading the PR's conversation
    const conversation = readConversation(services.storage, alias, "reviewer");

    // Then it has no copy of the thread, which the local discussion already shows
    expect(conversation.inline).toEqual([]);
  });

  test("a GitHub reply to a published Biff thread keeps its author's login", async () => {
    // Given a published Biff thread
    const discussion = await comment();
    await client().pr.openDiff.query({ pr });
    await client().review.publishThread.mutate({
      review: local,
      threadId: discussion.threads[0].id,
    });
    // And alice replies to it on GitHub
    github.pr(alias).published.inline.push({
      id: 2,
      body: "Zero is fine here.",
      user: { login: "alice" },
      html_url: "https://github.com/example/project/pull/12#discussion_r2",
      created_at: "2026-12-06T00:00:00Z",
      in_reply_to_id: 1,
    });

    // When the PR's conversation refreshes and the reader reads the discussion
    await refreshConversation(
      services.storage,
      services.github,
      services.threadSync,
      "example/project",
      12,
    );
    const saved = await client().review.discussion.query({ review: local });

    // Then the Biff thread holds alice's reply under her login, with its GitHub ID
    expect(saved.threads[0].messages[1]).toMatchObject({
      body: "Zero is fine here.",
      login: "alice",
      published: { id: 2 },
    });
  });
  test("a publish GitHub is holding doesn't block another review's write", async () => {
    // Given a Biff thread whose publication GitHub is holding
    const discussion = await comment();
    await client().pr.openDiff.query({ pr });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    publicationStarted = started.resolve;
    publicationGate = release.promise;
    const publishing = client().review.publishThread.mutate({
      review: local,
      threadId: discussion.threads[0].id,
    });
    await started.promise;

    // When another review saves a read receipt
    const saving = updateDiscussion(storage, "example/other/7", (other) => {
      other.commentReads = ["general:1"];
    });
    const outcome = await Promise.race([
      saving.then(() => "saved"),
      Bun.sleep(500).then(() => "blocked"),
    ]);
    release.resolve();
    await publishing;

    // Then the other review's write finished while GitHub held the publish
    expect(outcome).toEqual("saved");
  });

  test("an edit made while its thread is publishing changes the posted comment", async () => {
    // Given a Biff thread whose publication GitHub is holding
    const discussion = await comment();
    const thread = discussion.threads[0];
    await client().pr.openDiff.query({ pr });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    publicationStarted = started.resolve;
    publicationGate = release.promise;
    const publishing = client().review.publishThread.mutate({ review: local, threadId: thread.id });
    await started.promise;
    // And the reader edits the message before GitHub answers
    const editing = client().review.editOrDeleteMessage.mutate({
      review: local,
      action: "edit",
      threadId: thread.id,
      messageId: thread.messages[0].id,
      body: "Edited while publishing.",
    });

    // When GitHub accepts the original text
    release.resolve();
    await Promise.all([publishing, editing]);

    // Then GitHub's one comment has the edited text
    expect(published().map((comment) => comment.body)).toEqual([
      `Edited while publishing.\n\n<!-- biff:${thread.id}:${thread.messages[0].id} -->`,
    ]);
  });

  /** Set up a real shared discussion and publication before exercising either route. */
  async function publishedSession(): Promise<AgentSession> {
    const discussion = await comment();
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });
    await client().review.publishThread.mutate({
      review: local,
      threadId: discussion.threads[0].id,
    });
    return client().agentSessions.start.mutate({
      path: directory,
      bookmark: "feature",
      agentSession: "agent-session",
    });
  }
});
