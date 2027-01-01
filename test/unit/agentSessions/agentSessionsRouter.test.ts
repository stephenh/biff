import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { startSession } from "../../../src/server/agentSessions/agentSessionsRouter";
import { createServices, stopServices, type Services } from "../../../src/server/daemon/services";
import { Storage } from "../../../src/server/database/storage";
import { createThread } from "../../../src/server/reviews/reviewThreadActions";
import { readDiscussion, subscribeDiscussion } from "../../../src/server/reviews/reviewThreads";
import { recordPullRequest, requireReviewSnapshot } from "../../../src/server/reviews/reviews";
import { findOrCreateLocalReview } from "../../../src/server/reviews/localReviews";
import { queryReviewMetadata, updateReviewPr } from "../../../src/server/stores/reviewStore";
import { upsertWorkingCopy } from "../../../src/server/stores/workingCopyStore";
import { reviewAlias } from "../../../src/shared/reviews/reviewAliases";
import { FakeGitHub } from "../../fakes/FakeGitHub";
import { FakeWorkingCopyProvider, gitPatch } from "../../fakes/FakeWorkingCopyProvider";

const alias = "example/project/12";
const pr = { repo: "example/project", number: 12 };
const conversation = "opencode:ses_author";
const files = { "a.ts": { before: "old\n", after: "new\n" } };
const base = "0".repeat(40);

describe("agentSessionsRouter", () => {
  let services: Services;
  let github: FakeGitHub;
  let provider: FakeWorkingCopyProvider;
  /** The head of PR 12. The bookmark of the working copy `first` points to it. */
  let head: string;

  beforeEach(() => {
    github = new FakeGitHub();
    provider = new FakeWorkingCopyProvider();
    services = createServices(new Storage(":memory:"), github, "reviewer", {
      workingCopyProvider: provider,
    });
    head = addWorkingCopy("first");
    openPullRequest(head);
  });
  afterEach(async () => {
    await stopServices(services);
  });

  test("an agent receives comments when it attached before the reader first opened the PR", async () => {
    // Given an agent that attached to its new PR
    const session = await startSession(services, "first", { pr }, conversation);
    // When the reader comments on the PR
    await comment("Rename this");
    // Then the agent's session has the comment
    expect(await services.agentSessions.get(session.id)).toMatchObject({
      pr: alias,
      threads: [{ messages: [{ body: "Rename this" }] }],
    });
  });

  test("an agent receives a PR's comments when Biff linked the PR to another working copy", async () => {
    // Given a PR linked to one working copy
    await startSession(services, "first", { pr }, "opencode:ses_other");
    // And another working copy with the same bookmark
    addWorkingCopy("second");
    // When an agent attaches from the other working copy
    const session = await startSession(services, "second", { pr }, conversation);
    await comment("Rename this");
    // Then its session has the comment on the PR
    expect((await services.agentSessions.get(session.id)).threads).toMatchObject([
      { messages: [{ body: "Rename this" }] },
    ]);
  });

  test("a new checkout attaches to the PR even if another checkout links during capture", async () => {
    // Given a second checkout with an unpushed commit and no session yet
    addWorkingCopy("second");
    const commit = addWorkingCopy("second");
    // And Biff links the first checkout after recording the PR but before the second finishes loading
    const first = await services.workingCopies.bookmarkSnapshot("first", "feature");
    const capture = provider.bookmarkSnapshot.bind(provider);
    provider.bookmarkSnapshot = async (...args) => {
      await findOrCreateLocalReview(services.storage, first);
      return capture(...args);
    };
    // When the agent attaches from the second checkout
    const session = await startSession(services, "second", { pr }, conversation);
    // Then the linked review accepts comments on the second checkout's commit
    expect((await discussion()).identity?.id).toBe(session.reviewId);
    expect(queryReviewMetadata(services.storage.db, session.reviewId).commits).toEqual([
      head,
      commit,
    ]);
    await requireReviewSnapshot(
      services.storage,
      services.agentSessions.openAlias(session.id),
      commit,
    );
  });

  test("an agent attaches before it pushes its latest commit", async () => {
    // Given a PR whose head is older than the bookmark
    github.pr(alias).activity.head = "c".repeat(40);
    // When the agent attaches
    await startSession(services, "first", { pr }, conversation);
    // Then the PR's page can send comments to it
    expect((await discussion()).agentAttached).toEqual(true);
  });

  test("a refreshed session stays on its PR when the snapshot names another review", async () => {
    // Given an agent on a PR that Biff linked to another working copy
    await startSession(services, "first", { pr }, "opencode:ses_other");
    addWorkingCopy("second");
    const session = await startSession(services, "second", { pr }, conversation);
    // When it refreshes, and the new snapshot names a different review
    const refreshed = await services.agentSessions.refresh(session.id, async (previous) => ({
      ...previous,
      identity: { id: "f".repeat(64), closed: false },
    }));
    // Then the session still shares the PR's review
    expect(refreshed.pr).toEqual(alias);
  });

  test("attaching the same conversation to a PR again resumes its session", async () => {
    // Given an attached conversation
    const session = await startSession(services, "first", { pr }, conversation);
    // When it attaches again
    const resumed = await startSession(services, "first", { pr }, conversation);
    // Then it keeps its session
    expect(resumed.id).toEqual(session.id);
  });

  test("resuming an attached session does not notify discussion listeners", async () => {
    // Given a listener watching an attached conversation
    await startSession(services, "first", { pr }, conversation);
    let changes = 0;
    const unsubscribe = subscribeDiscussion(services.storage, () => changes++);
    // When the agent resumes the same session
    await startSession(services, "first", { pr }, conversation);
    unsubscribe();
    // Then the listener receives no change
    expect(changes).toBe(0);
  });

  test("a finished session stops receiving the PR's comments", async () => {
    // Given an attached agent
    const session = await startSession(services, "first", { pr }, conversation);
    // When its session finishes
    await services.agentSessions.finish(session.id);
    // Then the PR's page no longer sends comments to it
    expect((await discussion()).agentAttached).toEqual(false);
  });

  test("an agent that must poll for comments doesn't count as attached", async () => {
    // Given a PR
    // When an agent on a host without push delivery starts a session on it
    await startSession(services, "first", { pr }, crypto.randomUUID());
    // Then the PR's page doesn't send comments to it
    expect((await discussion()).agentAttached).toEqual(false);
  });

  test("an agent can't attach to a closed PR", async () => {
    // Given a closed PR
    github.pr(alias).state = "CLOSED";
    // When an agent attaches to it
    const started = startSession(services, "first", { pr }, conversation);
    // Then Biff says why it can't
    await expect(started).rejects.toThrow("The PR is closed.");
  });

  test("an agent can't attach to a reopened PR whose review Biff already ended", async () => {
    // Given a PR that Biff saw closed
    await recordPullRequest(services.storage, alias, [head], true, head);
    // When an agent attaches after someone reopens it
    const started = startSession(services, "first", { pr }, conversation);
    // Then Biff says why it can't
    await expect(started).rejects.toThrow("Biff ended this PR's review when the PR closed.");
  });

  test("a local review leaves its old PR when the agent starts unrelated work", async () => {
    // Given a session on unbookmarked work that became a PR
    const local = await startSession(services, "first", {}, conversation);
    await recordPullRequest(services.storage, alias, [head], false, head);
    updateReviewPr(services.storage.db, local.reviewId, alias);
    // When the agent starts unrelated work and refreshes
    const next = await findOrCreateLocalReview(services.storage, local.snapshot, true);
    const refreshed = await services.agentSessions.refresh(local.id, async (previous) => ({
      ...previous,
      bookmark: "",
      identity: next,
    }));
    // Then the session follows the new work's review
    expect(refreshed.reviewId).toEqual(next.id);
  });

  test("the browser can still name a session's review after Biff links the PR elsewhere", async () => {
    // Given an agent whose working copy has a commit that the PR doesn't
    addWorkingCopy("second");
    addWorkingCopy("second");
    const session = await startSession(services, "second", { pr }, conversation);
    // When Biff links the PR to the working copy that has its head
    await startSession(services, "first", { bookmark: "feature" }, "opencode:ses_other");
    // Then the alias that the browser builds from the session names the PR's review
    const { reviewId } = await services.agentSessions.get(session.id);
    const shown = await readDiscussion(
      services.storage,
      reviewAlias({ workingCopy: "second", id: reviewId }),
    );
    expect(shown.identity?.id).toEqual(reviewId);
    expect(reviewId).not.toEqual(session.reviewId);
  });

  /** Register a working copy whose bookmark `feature` changes `files`. Returns the bookmark's commit. */
  function addWorkingCopy(id: string): string {
    const copy = provider.save({ id, files });
    upsertWorkingCopy(services.storage.db, copy.workingCopy);
    return copy.selected.commit_id;
  }

  /** Open PR 12 from the bookmark `feature`. */
  function openPullRequest(commit: string): void {
    github.open(alias, {
      head: commit,
      base,
      headRef: "feature",
      patch: gitPatch(files),
      files: { [base]: { "a.ts": "old\n" }, [commit]: { "a.ts": "new\n" } },
    });
  }

  /** Post a private comment on line 1, as the PR page does. */
  async function comment(body: string): Promise<void> {
    await createThread(
      services,
      { alias, ...pr },
      { path: "a.ts", side: "RIGHT", line: 1, commitId: head, baseCommitId: base, body },
    );
  }

  /** The PR's discussion, as its page shows it. */
  function discussion() {
    return readDiscussion(services.storage, alias);
  }
});
