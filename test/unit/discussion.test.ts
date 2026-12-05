import { readDiscussion, updateDiscussion } from "../../server/discussionThreads";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createApi } from "../../server/api";
import { runCommand, type RunCommand } from "../../server/commands";
import { Storage } from "../../server/storage";
import type { Discussion } from "../../shared/discussion";
import type { ReviewSession } from "../../shared/reviewSession";
import type { DiscussionComment, LocalReview } from "../../shared/types";
import { createTwoFilesPatch } from "diff";
import { apiClient } from "./apiClient";
import type { WorkspaceReviewRef } from "../../server/trpc/refs";
import { stopServices, type Services } from "../../server/services";
import { testServices } from "./testServices";

describe("discussion", () => {
  let directory: string;
  let storage: Storage;
  let services: Services;
  let api: ReturnType<typeof createApi>;
  let snapshot: LocalReview;
  let local: WorkspaceReviewRef;
  let published: DiscussionComment[];
  let remoteHead: string;
  let remoteOld: string;
  let remoteBase: string;
  let loseResponse: boolean;
  let rejectChanges: boolean;
  let threadResolved: boolean;
  let rejectResolution: boolean;
  let publicationGate: Promise<void> | undefined;
  let publicationStarted: (() => void) | undefined;
  const oldText = "const first = 1;\nconst second = 2;\n";
  const newText = "const first = 10;\nconst second = 20;\n";
  const pr = { repo: "example/project", number: 12 };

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
    services = testServices(storage, githubFixture);
    const workspace = await services.workspaces.add(directory);
    api = createApi(services);
    snapshot = await client().workspaces.review.query({ id: workspace.id, bookmark: "feature" });
    local = { workspace: workspace.id, id: snapshot.progressScope! };
    published = [];
    remoteHead = snapshot.selected.commit_id;
    remoteOld = oldText;
    remoteBase = snapshot.base!.commit_id;
    loseResponse = false;
    rejectChanges = false;
    threadResolved = false;
    rejectResolution = false;
    publicationGate = undefined;
    publicationStarted = undefined;
  });

  afterEach(async () => {
    await stopServices(services);
    await rm(directory, { recursive: true, force: true });
  });

  /** Serve a GitHub-shaped stateful fixture; no test can publish to a real repository. */
  async function githubFixture(
    args: string[],
    options?: Parameters<RunCommand>[1],
  ): Promise<string> {
    const path = args[2];
    if (path === "user") return JSON.stringify({ login: "reviewer" });
    if (path === "graphql") {
      const query = args.find((arg) => arg.startsWith("query="))!;
      // Viewed sync reads GitHub's Viewed flags, which start unviewed, and may then mark files.
      if (query.includes("viewerViewedState"))
        return JSON.stringify([
          {
            data: {
              repository: {
                pullRequest: {
                  files: { nodes: [{ path: "file.ts", viewerViewedState: "UNVIEWED" }] },
                },
              },
            },
          },
        ]);
      if (query.includes("FileAsViewed")) return JSON.stringify({ data: {} });
      if (query.includes("reviewThreads("))
        return JSON.stringify([
          {
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    nodes: published
                      .filter((entry) => !entry.in_reply_to_id)
                      .map((entry) => ({
                        id: `THREAD_${entry.id}`,
                        isResolved: threadResolved,
                        viewerCanResolve: true,
                        viewerCanUnresolve: true,
                        comments: { nodes: [{ databaseId: entry.id }] },
                      })),
                  },
                },
              },
            },
          },
        ]);
      if (query.includes("p0: repository"))
        return JSON.stringify({
          data: {
            p0: {
              pullRequest: {
                number: 12,
                title: "Test PR",
                url: "https://github.com/example/project/pull/12",
                repository: { nameWithOwner: "example/project" },
                author: { login: "author" },
                isDraft: false,
                updatedAt: "2026-10-26T00:00:00Z",
                state: "OPEN",
                closedAt: null,
                mergedAt: null,
                headRefOid: remoteHead,
                baseRefOid: remoteBase,
                reviewDecision: "REVIEW_REQUIRED",
                reviewRequests: { nodes: [] },
                latestOpinionatedReviews: { nodes: [] },
                commits: { nodes: [] },
              },
            },
          },
        });
      if (!args.includes("threadId=THREAD_1")) throw new Error("Wrong thread ID");
      if (rejectResolution) throw new Error("GitHub rejected thread resolution");
      threadResolved = !query.includes("unresolveReviewThread(");
      return JSON.stringify({
        data: {
          [threadResolved ? "resolveReviewThread" : "unresolveReviewThread"]: {
            thread: {
              id: "THREAD_1",
              isResolved: threadResolved,
              viewerCanResolve: !threadResolved,
              viewerCanUnresolve: threadResolved,
            },
          },
        },
      });
    }
    if (args.includes("PATCH") || args.includes("DELETE")) {
      if (rejectChanges) throw new Error("GitHub rejected this comment change");
      const match = /^repos\/example\/project\/pulls\/comments\/(\d+)$/.exec(path);
      if (!match) throw new Error(`Unexpected comment change: ${path}`);
      const id = Number(match[1]);
      if (args.includes("DELETE")) published = published.filter((entry) => entry.id !== id);
      else published.find((entry) => entry.id === id)!.body = JSON.parse(options!.input!).body;
      return "";
    }
    if (options?.input) {
      const body = JSON.parse(options.input);
      const comment: DiscussionComment = {
        ...body,
        id: published.length + 1,
        user: { login: "reviewer" },
        html_url: `https://github.com/example/project/pull/12#discussion_r${published.length + 1}`,
      };
      const reply = /\/comments\/(\d+)\/replies$/.exec(path);
      if (reply) comment.in_reply_to_id = Number(reply[1]);
      else if (path !== "repos/example/project/pulls/12/comments")
        throw new Error(`Unexpected write: ${path}`);
      published.push(comment);
      publicationStarted?.();
      await publicationGate;
      if (loseResponse) {
        loseResponse = false;
        throw new Error("Connection lost after GitHub accepted the comment");
      }
      return JSON.stringify(comment);
    }
    if (path === "repos/example/project/pulls/12")
      return JSON.stringify({
        node_id: "PR_12",
        state: "open",
        number: 12,
        changed_files: 1,
        head: { sha: remoteHead },
        base: { sha: remoteBase },
      });
    if (path.startsWith("repos/example/project/pulls/12/commits"))
      return JSON.stringify([[{ sha: remoteHead }]]);
    if (path.startsWith("repos/example/project/pulls/12/comments"))
      return JSON.stringify([published]);
    if (
      path.startsWith("repos/example/project/issues/12/comments") ||
      path.startsWith("repos/example/project/pulls/12/reviews")
    )
      return JSON.stringify([[]]);
    if (path.startsWith("repos/example/project/compare/"))
      return args.includes("Accept: application/vnd.github.diff")
        ? createTwoFilesPatch(
            "file.ts",
            "file.ts",
            path.includes(`${remoteBase}...`) ? remoteOld : oldText,
            newText,
          )
        : JSON.stringify({ merge_base_commit: { sha: remoteBase } });
    if (path.startsWith("repos/example/project/contents/file.ts?ref="))
      return path.endsWith(snapshot.base!.commit_id) ? remoteOld : newText;
    throw new Error(`Unexpected GitHub request: ${args.join(" ")}`);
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
      `jj/${snapshot.workspace.id}/${snapshot.progressScope}`,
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
    await client().pr.review.query({ pr: { repo: "example/project", number: 12 } });

    // Then GitHub receives no writes
    expect(published).toEqual([]);
  });

  test("the PR view reads the same durable local thread", async () => {
    // Given a local comment before the PR is opened
    const localDiscussion = await comment();

    // When opening its PR and reading its local discussion
    await client().pr.review.query({ pr: { repo: "example/project", number: 12 } });
    const discussion = await client().review.discussion.query({ review: pr });

    // Then both views address exactly the same thread
    expect(discussion.threads).toMatchObject(localDiscussion.threads);
  });

  test("explicit publication records a GitHub receipt for the exact message", async () => {
    // Given a local thread on a linked PR
    const discussion = await comment();
    await client().pr.review.query({ pr: { repo: "example/project", number: 12 } });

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
    await client().pr.review.query({ pr: { repo: "example/project", number: 12 } });

    // When publishing the thread
    await client().review.publishThread.mutate({
      review: local,
      threadId: discussion.threads[0].id,
    });

    // Then GitHub receives the complete range on the correct side
    expect(published[0]).toMatchObject({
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
    await client().pr.review.query({ pr: { repo: "example/project", number: 12 } });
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

  test("lost publication responses remain explicitly unconfirmed", async () => {
    // Given a publication whose GitHub response will be lost
    const discussion = await comment();
    await client().pr.review.query({ pr: { repo: "example/project", number: 12 } });
    loseResponse = true;

    // When publishing the comment
    const result = await client().review.publishThread.mutate({
      review: local,
      threadId: discussion.threads[0].id,
    });

    // Then it is not mislabeled as definitely unpublished
    expect(result.threads[0].messages[0].publicationPending).toBe(true);
  });

  test("retrying an interrupted publication does not duplicate the GitHub comment", async () => {
    // Given a comment accepted by GitHub whose response was lost
    const discussion = await comment();
    await client().pr.review.query({ pr: { repo: "example/project", number: 12 } });
    loseResponse = true;
    await client().review.publishThread.mutate({
      review: local,
      threadId: discussion.threads[0].id,
    });

    // When the user retries publication
    await client().review.publishThread.mutate({
      review: pr,
      threadId: discussion.threads[0].id,
    });

    // Then the existing remote comment is recovered rather than reposted
    expect(published).toHaveLength(1);
  });

  test("an unchanged hunk remains publishable after the head changes", async () => {
    // Given a local thread and a PR that has moved to another commit
    const discussion = await comment();
    await client().pr.review.query({ pr: { repo: "example/project", number: 12 } });
    remoteHead = "a".repeat(40);

    // When publishing the old thread
    await client().review.publishThread.mutate({
      review: local,
      threadId: discussion.threads[0].id,
    });

    // Then the comment is published against the new head rather than the original commit
    expect(published).toMatchObject([{ commit_id: remoteHead, line: 2 }]);
  });

  test("a different PR base still receives a comment whose lines are unchanged", async () => {
    // Given identical head content but different old-side source on the PR
    const discussion = await comment();
    await client().pr.review.query({ pr: { repo: "example/project", number: 12 } });
    remoteOld = "Different base contents\n";
    remoteBase = "d".repeat(40);

    // When publishing the local snapshot's comment
    await client().review.publishThread.mutate({
      review: local,
      threadId: discussion.threads[0].id,
    });

    // Then the comment recovers onto the same unchanged lines, because only the old side moved
    expect(published).toMatchObject([{ path: "file.ts", side: "RIGHT", start_line: 1, line: 2 }]);
  });

  test("an attached agent receives comments saved through the ordinary bookmark endpoint", async () => {
    // Given an agent attached to the same bookmark review
    const session = await client().agentReview.start.mutate({
      path: directory,
      bookmark: "feature",
      agentSession: "agent-session",
    });

    // When a user saves a comment without an agent-session URL
    await comment();
    const feedback = await client().agentReview.wait.query({ id: session.id });

    // Then the agent receives that durable user message
    expect(feedback.threads[0].messages.map((message) => message.body)).toEqual([
      "Please explain these values.",
    ]);
  });

  test("agent replies are shared with the bookmark", async () => {
    // Given a shared comment and an attached agent
    const discussion = await comment();
    const session = await client().agentReview.start.mutate({
      path: directory,
      bookmark: "feature",
      agentSession: "agent-session",
    });

    // When the agent replies through its existing protocol
    await client().agentReview.reply.mutate({
      id: session.id,
      threadId: discussion.threads[0].id,
      body: "These values cover the boundary.",
      author: "agent",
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
    await client().workspaces.startReview.mutate({
      id: snapshot.workspace.id,
      bookmark: "feature",
    });
    const next = await client().workspaces.review.query({
      id: snapshot.workspace.id,
      bookmark: "feature",
    });
    const discussion = await client().review.discussion.query({
      review: { workspace: snapshot.workspace.id, id: next.progressScope! },
    });

    // Then the new work has its own empty discussion
    expect(discussion.threads).toEqual([]);
  });

  test("an agent reply does not inherit the root comment's publication status", async () => {
    // Given a published local thread with an attached agent
    const discussion = await comment();
    await client().pr.review.query({ pr: { repo: "example/project", number: 12 } });
    await client().review.publishThread.mutate({
      review: local,
      threadId: discussion.threads[0].id,
    });
    const session = await client().agentReview.start.mutate({
      path: directory,
      bookmark: "feature",
      agentSession: "agent-session",
    });

    // When the agent replies to the published root
    await client().agentReview.reply.mutate({
      id: session.id,
      threadId: discussion.threads[0].id,
      body: "Fixed locally.",
      author: "agent",
    });
    const result = await client().review.discussion.query({ review: local });

    // Then its new reply is still local
    expect(result.threads[0].messages[1].published).toBeUndefined();
  });

  test("publishing a new reply reuses the already-published root", async () => {
    // Given a published root and a saved local reply
    const discussion = await comment();
    await client().pr.review.query({ pr: { repo: "example/project", number: 12 } });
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
    expect(published[1].in_reply_to_id).toBe(1);
  });

  test("two tabs publishing the same thread create only one GitHub comment", async () => {
    // Given one local thread visible in both linked views
    const discussion = await comment();
    await client().pr.review.query({ pr: { repo: "example/project", number: 12 } });
    const threadId = discussion.threads[0].id;

    // When both tabs publish concurrently
    await Promise.all([
      client().review.publishThread.mutate({ review: local, threadId }),
      client().review.publishThread.mutate({ review: pr, threadId }),
    ]);

    // Then serialized receipt checks prevent duplicate publication
    expect(published).toHaveLength(1);
  });

  test("a reply saved during publication is not added to the outgoing batch", async () => {
    // Given a linked thread whose GitHub write is in flight
    const discussion = await comment();
    await client().pr.review.query({ pr: { repo: "example/project", number: 12 } });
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
    try {
      await client().review.replyToThread.mutate({
        submissionId: crypto.randomUUID(),
        review: local,
        threadId: discussion.threads[0].id,
        body: "Keep this new reply local.",
      });
    } finally {
      release.resolve();
    }
    await publishing;
    const result = await client().review.discussion.query({ review: local });

    // Then only the original message was published
    expect(result.threads[0].messages[1].published).toBeUndefined();
  });

  test("comments saved locally from the PR view appear in its bookmark review", async () => {
    // Given an automatically associated PR and bookmark
    await client().pr.review.query({ pr: { repo: "example/project", number: 12 } });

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
    await client().pr.review.query({ pr: { repo: "example/project", number: 12 } });
    const thread = discussion.threads[0];

    // When the user edits the local message
    await client().review.changeThreadMessage.mutate({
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
    const session = await client().agentReview.start.mutate({
      path: directory,
      bookmark: "feature",
      agentSession: "agent-session",
    });

    // When that comment is edited
    await client().review.changeThreadMessage.mutate({
      review: local,
      action: "edit",
      threadId: thread.id,
      messageId: thread.messages[0].id,
      body: "Changed request.",
    });
    const updated = await client().agentReview.get.query({ id: session.id });

    // Then the revised message advances the agent's feedback cursor
    expect(updated.humanSequence).toBeGreaterThan(session.humanSequence);
  });

  test("deleting the last local comment removes its thread from an attached session", async () => {
    // Given a local comment also visible to an agent
    const discussion = await comment();
    const thread = discussion.threads[0];
    const session = await client().agentReview.start.mutate({
      path: directory,
      bookmark: "feature",
      agentSession: "agent-session",
    });

    // When the user deletes it and the agent updates its acknowledgment
    await client().review.changeThreadMessage.mutate({
      review: local,
      action: "delete",
      threadId: thread.id,
      messageId: thread.messages[0].id,
    });
    await client().agentReview.acknowledge.mutate({ id: session.id, sequence: session.sequence });
    const saved = await client().review.discussion.query({ review: local });

    // Then the deleted thread is not resurrected by the session
    expect(saved.threads).toEqual([]);
  });

  test("editing a published local message updates GitHub and preserves its receipt marker", async () => {
    // Given a published Biff comment
    const discussion = await comment();
    const thread = discussion.threads[0];
    await client().pr.review.query({ pr: { repo: "example/project", number: 12 } });
    await client().review.publishThread.mutate({ review: local, threadId: thread.id });

    // When the user edits it
    await client().review.changeThreadMessage.mutate({
      review: local,
      action: "edit",
      threadId: thread.id,
      messageId: thread.messages[0].id,
      body: "Updated on GitHub.",
    });

    // Then the remote comment has the revised text and original recovery marker
    expect(published[0].body).toBe(
      `Updated on GitHub.\n\n<!-- biff:${thread.id}:${thread.messages[0].id} -->`,
    );
  });

  test("deleting a published comment through the PR also removes its local copy", async () => {
    // Given a published local comment
    const discussion = await comment();
    await client().pr.review.query({ pr: { repo: "example/project", number: 12 } });
    await client().review.publishThread.mutate({
      review: local,
      threadId: discussion.threads[0].id,
    });

    // When deleting it through the GitHub discussion endpoint
    await apiClient(api).pr.changeComment.mutate({
      pr: { repo: "example/project", number: 12 },
      id: published[0].id,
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
    await client().pr.review.query({ pr: { repo: "example/project", number: 12 } });
    await client().review.publishThread.mutate({ review: local, threadId: thread.id });
    rejectChanges = true;

    // When the edit fails
    try {
      await client().review.changeThreadMessage.mutate({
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

  test("resolving a published local thread also resolves it on GitHub", async () => {
    // Given a published local thread
    const discussion = await comment();
    const thread = discussion.threads[0];
    await client().pr.review.query({ pr: { repo: "example/project", number: 12 } });
    await client().review.publishThread.mutate({ review: local, threadId: thread.id });

    // When resolving it from the local discussion
    await client().review.resolveLocalThread.mutate({
      review: local,
      threadId: thread.id,
      resolved: true,
    });

    // Then GitHub's actual thread is resolved
    expect(threadResolved).toBe(true);
  });

  test("resolving a GitHub thread updates its durable Biff copy", async () => {
    // Given a published local thread
    const discussion = await comment();
    await client().pr.review.query({ pr: { repo: "example/project", number: 12 } });
    await client().review.publishThread.mutate({
      review: local,
      threadId: discussion.threads[0].id,
    });

    // When resolving it through the GitHub thread endpoint
    await apiClient(api).pr.resolveThread.mutate({
      pr: { repo: "example/project", number: 12 },
      id: "THREAD_1",
      resolved: true,
    });
    const saved = await client().review.discussion.query({ review: local });

    // Then the linked local discussion agrees with GitHub
    expect(saved.threads[0].resolved).toBe(true);
  });
  test("local discussion rejects editing an agent message", async () => {
    // Given a shared thread with an agent reply
    const discussion = await comment();
    const session = await client().agentReview.start.mutate({
      path: directory,
      bookmark: "feature",
      agentSession: "agent-session",
    });
    await client().agentReview.reply.mutate({
      id: session.id,
      threadId: discussion.threads[0].id,
      body: "Agent answer",
      author: "agent",
    });
    const current = await client().review.discussion.query({ review: local });

    // When the user attempts to edit that reply
    const result = client().review.changeThreadMessage.mutate({
      review: local,
      action: "edit",
      threadId: current.threads[0].id,
      messageId: current.threads[0].messages[1].id,
      body: "Replacement",
    });

    // Then ownership is enforced at the API boundary
    await expect(result).rejects.toThrow("You can only change your own comments.");
  });

  test("collaboration rejects deleting an agent message", async () => {
    // Given a shared thread with an agent reply
    const discussion = await comment();
    const session = await client().agentReview.start.mutate({
      path: directory,
      bookmark: "feature",
      agentSession: "agent-session",
    });
    await client().agentReview.reply.mutate({
      id: session.id,
      threadId: discussion.threads[0].id,
      body: "Agent answer",
      author: "agent",
    });
    const current = await client().review.discussion.query({ review: local });

    // When the user attempts deletion through the collaboration API
    const result = client().agentReview.changeMessage.mutate({
      id: session.id,
      action: "delete",
      threadId: current.threads[0].id,
      messageId: current.threads[0].messages[1].id,
    });

    // Then the linked discussion enforces ownership too
    await expect(result).rejects.toThrow("You can only change your own comments.");
  });
  test("resolving a local thread persists only its displayed message receipts", async () => {
    // Given a displayed local thread followed by a newly arrived agent reply
    const initial = await comment();
    const thread = initial.threads[0];
    const keys = thread.messages.map((message) => `local:${message.id}`);
    await updateDiscussion(
      storage,
      `jj/${snapshot.workspace.id}/${snapshot.progressScope}`,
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
    await client().review.resolveLocalThread.mutate({
      review: local,
      threadId: thread.id,
      resolved: true,
      keys,
    });

    // Then the late reply has no receipt
    expect(await apiClient(api).review.commentReads.query({ review: local })).toEqual(keys);
  });
  test("agent-session resolution updates the published GitHub thread", async () => {
    // Given a published thread shared with an agent session
    const session = await publishedSession();

    // When the agent resolves it through the session API
    await client().agentReview.resolve.mutate({
      id: session.id,
      threadId: session.threads[0].id,
      resolved: true,
      author: "agent",
    });

    // Then GitHub agrees with the requested resolution
    expect(threadResolved).toBe(true);
  });

  test.each(["standalone", "session"])(
    "%s reopening updates the published GitHub thread",
    async (entry) => {
      // Given a published thread resolved through the standalone discussion
      const session = await publishedSession();
      const threadId = session.threads[0].id;
      await client().review.resolveLocalThread.mutate({
        review: local,
        threadId,
        resolved: true,
      });

      // When either entry point reopens that thread
      if (entry === "standalone")
        await client().review.resolveLocalThread.mutate({
          review: local,
          threadId,
          resolved: false,
        });
      else
        await client().agentReview.resolve.mutate({
          id: session.id,
          threadId,
          resolved: false,
          author: "user",
        });

      // Then GitHub is reopened in either case
      expect(threadResolved).toBe(false);
    },
  );

  test("agent resolution does not acknowledge human messages", async () => {
    // Given a published thread with unread messages
    const session = await publishedSession();
    const thread = session.threads[0];

    // When an agent resolves it, even with supplied read keys
    await client().agentReview.resolve.mutate({
      id: session.id,
      threadId: thread.id,
      resolved: true,
      author: "agent",
      keys: thread.messages.map((message) => `local:${message.id}`),
    });

    // Then no human read receipts are created
    expect(await apiClient(api).review.commentReads.query({ review: local })).toEqual([]);
  });

  test("human session resolution acknowledges only displayed messages", async () => {
    // Given a published thread displayed before another reply arrives
    const session = await publishedSession();
    const thread = session.threads[0];
    const keys = thread.messages.map((message) => `local:${message.id}`);
    // And a newer reply in the shared discussion
    await client().review.replyToThread.mutate({
      submissionId: crypto.randomUUID(),
      review: local,
      threadId: thread.id,
      body: "New reply",
    });

    // When the human resolves the earlier snapshot through the session API
    await client().agentReview.resolve.mutate({
      id: session.id,
      threadId: thread.id,
      resolved: true,
      author: "user",
      keys,
    });

    // Then the newer reply stays unread in the canonical discussion
    expect(await apiClient(api).review.commentReads.query({ review: local })).toEqual(keys);
  });

  test("failed session resolution leaves the shared thread unresolved", async () => {
    // Given a published thread whose remote resolution will fail
    const session = await publishedSession();
    rejectResolution = true;

    // When the session attempts resolution
    await client()
      .agentReview.resolve.mutate({
        id: session.id,
        threadId: session.threads[0].id,
        resolved: true,
        author: "user",
      })
      .catch(() => {});

    // Then the durable discussion retains the last acknowledged resolution
    expect((await client().review.discussion.query({ review: local })).threads[0].resolved).toBe(
      false,
    );
  });

  test("failed session resolution leaves messages unread", async () => {
    // Given a published thread whose remote resolution will fail
    const session = await publishedSession();
    rejectResolution = true;

    // When a human attempts to resolve and acknowledge its messages
    await client()
      .agentReview.resolve.mutate({
        id: session.id,
        threadId: session.threads[0].id,
        resolved: true,
        author: "user",
      })
      .catch(() => {});

    // Then no read receipts are committed
    expect(await apiClient(api).review.commentReads.query({ review: local })).toEqual([]);
  });

  test("editing a published message through the session updates GitHub", async () => {
    // Given a published message shared with an agent session
    const session = await publishedSession();
    const thread = session.threads[0];
    const message = thread.messages[0];

    // When the human edits it through the session endpoint
    await client().agentReview.changeMessage.mutate({
      id: session.id,
      action: "edit",
      threadId: thread.id,
      messageId: message.id,
      body: "Updated through the session.",
    });

    // Then GitHub receives the edit with its publication marker intact
    expect(published[0].body).toBe(
      `Updated through the session.\n\n<!-- biff:${thread.id}:${message.id} -->`,
    );
  });

  test("deleting a published message through the session removes it from GitHub", async () => {
    // Given a published thread with one message
    const session = await publishedSession();
    const thread = session.threads[0];

    // When the human deletes that message through the session endpoint
    await client().agentReview.changeMessage.mutate({
      id: session.id,
      action: "delete",
      threadId: thread.id,
      messageId: thread.messages[0].id,
    });

    // Then GitHub no longer contains the published message
    expect(published).toEqual([]);
  });

  test("a rejected session edit preserves the acknowledged local message", async () => {
    // Given a published message whose GitHub edit will fail
    const session = await publishedSession();
    const thread = session.threads[0];
    rejectChanges = true;

    // When the human attempts an edit through the session endpoint
    await client()
      .agentReview.changeMessage.mutate({
        id: session.id,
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
    snapshot = await client().workspaces.review.query({ id: snapshot.workspace.id, bookmark: "" });
    local = { workspace: snapshot.workspace.id, id: snapshot.progressScope! };
    // And a comment posted before the agent starts its default review
    const discussion = await comment();

    // When the agent opens and refreshes that review
    const session = await client().agentReview.start.mutate({
      path: directory,
      agentSession: "wip-agent",
    });
    const refreshed = await client().agentReview.refresh.mutate({ id: session.id });

    // Then the browser's comment is available for delivery in the same discussion
    expect(refreshed).toMatchObject({
      reviewId: snapshot.identity!.id,
      acknowledged: 0,
      humanSequence: 1,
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
    await client().pr.review.query({ pr });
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
    remoteHead = "f".repeat(40);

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

  test("a retried agent-session comment saves one thread", async () => {
    // Given an agent review and a comment whose response was lost
    const session = await client().agentReview.start.mutate({
      path: directory,
      bookmark: "feature",
      agentSession: "retry-agent",
    });
    const input = {
      id: session.id,
      path: "file.ts",
      line: 1,
      side: "RIGHT" as const,
      commitId: session.snapshot.selected.commit_id,
      baseCommitId: session.snapshot.base?.commit_id,
      body: "Saved once",
      submissionId: "20000000-0000-4000-8000-000000000005",
    };
    await client().agentReview.createThread.mutate(input);

    // When the browser retries it
    const retried = await client().agentReview.createThread.mutate(input);

    // Then the session holds one thread
    expect(retried.threads.map((thread) => thread.messages[0].body)).toEqual(["Saved once"]);
  });

  test("a retried agent reply adds no message and wakes nobody", async () => {
    // Given an agent's reply whose response was lost
    const session = await publishedSession();
    const reply = {
      id: session.id,
      threadId: session.threads[0].id,
      body: "Agent replied once",
      author: "agent" as const,
      submissionId: "20000000-0000-4000-8000-000000000006",
    };
    const first = await client().agentReview.reply.mutate(reply);

    // When the agent retries it
    const retried = await client().agentReview.reply.mutate(reply);

    // Then the session is unchanged, including its delivery sequence
    expect(retried).toEqual(first);
  });

  /** Set up a real shared discussion and publication before exercising either route. */
  async function publishedSession(): Promise<ReviewSession> {
    const discussion = await comment();
    await client().pr.review.query({ pr: { repo: "example/project", number: 12 } });
    await client().review.publishThread.mutate({
      review: local,
      threadId: discussion.threads[0].id,
    });
    return client().agentReview.start.mutate({
      path: directory,
      bookmark: "feature",
      agentSession: "agent-session",
    });
  }
});
