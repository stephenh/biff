import { reviewIdFor } from "../../support/reviewIds";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { Storage } from "../../../src/server/database/storage";
import { Inbox } from "../../../src/server/prs/inbox/inbox";
import { hunkApprovals, updateHunkApprovals } from "../../../src/server/reviews/logicalHunks";
import { beginHunkGeneration } from "../../../src/server/reviews/hunkGenerations";
import { recordPrHunks } from "../../../src/server/reviews/reconciliation";
import { recordPullRequest } from "../../../src/server/reviews/reviews";
import { queryReviewByAlias } from "../../../src/server/stores/reviewStore";
import { acknowledgeNewChanges, newChangesStatus } from "../../../src/server/prs/prUserState";
import { inboxMatches } from "../../../src/shared/prs/inbox/inbox";
import type { GitHubComment } from "../../../src/shared/reviews/githubComments";
import type { PullRequestDiff, PullRequestSummary } from "../../../src/shared/prs/prs";
import { createApi } from "../../../src/server/daemon/api";
import { apiClient } from "../../support/apiClient";
import { testServices } from "../../support/testServices";
import { FakeGitHub, type FakeActivity, type FakePullRequest } from "../../fakes/FakeGitHub";
import { followUpHunk } from "../../../src/server/reviews/followUps";
import { identifyHunks } from "../../../src/shared/diffs/hunkIdentity";
import { parsePatch } from "../../../src/client/viewer/patches";
import { openInbox } from "../../support/openInbox";
import { gitHubPatch } from "../../../src/server/github/githubClient";

describe("newChanges", () => {
  let storage: Storage;
  let inbox: Inbox;
  let github: FakeGitHub;
  let current: PullRequestDiff;
  let reviews: GitHubComment[];
  let reviewRequested: boolean;
  const id = "example/repo/1";
  const firstHead = "a".repeat(40);
  const nextHead = "b".repeat(40);

  beforeEach(async () => {
    // Freeze Biff's clock, so each test decides when time moves; see `publish`.
    setSystemTime(new Date("2026-11-06T12:00:00Z"));
    storage = new Storage(":memory:");
    reviews = [];
    reviewRequested = false;
    current = comparison(firstHead, "after");
    github = comparisonSource();
    inbox = openInbox(storage, "me", github, Date.now, { refresh: reconcile });
    // The reader opened the PR, so the inbox tracks it whether or not GitHub requests their review.
    await inbox.track("example/repo", 1);
    await inbox.refresh("requested");
  });
  afterEach(async () => {
    setSystemTime();
    await inbox.drain();
    await storage.close();
  });

  /**
   * GitHub as the inbox sees it, answering from the comparison, review request, and reviews each test sets up.
   *
   * Tests replace `current` rather than editing it, so each read first copies the latest state into the fake PR.
   * The inbox's thread sync is `reconcile`, which classifies the comparison as the daemon's does.
   */
  function comparisonSource(): FakeGitHub {
    const source = new FakeGitHub();
    const remote = source.add(summary(current, reviews), activityOf(), { discoverable: false });
    const discover = source.searchPullRequests.bind(source);
    const lookUp = source.trackedPullRequests.bind(source);
    source.searchPullRequests = (view) => {
      follow(remote);
      return discover(view);
    };
    source.trackedPullRequests = (ids) => {
      follow(remote);
      return lookUp(ids);
    };
    return source;
  }

  /** Copy this test's current comparison into the fake PR. */
  function follow(remote: FakePullRequest): void {
    remote.summary = summary(current, reviews);
    remote.activity = activityOf();
    remote.state = current.pr.state === "open" ? "OPEN" : "CLOSED";
  }

  /** The PR's status and discussion for the current comparison and reviews. */
  function activityOf(): FakeActivity {
    return {
      head: current.pr.head.sha,
      checks: "Passing",
      reviewDecision: "APPROVED",
      reviewRequested,
      events: [],
      conversation: { comments: [], inline: [], reviews },
    };
  }

  /** Exercise the same classified comparison used by dashboard thread synchronization. */
  async function reconcile() {
    await recordPullRequest(
      storage,
      id,
      [current.pr.head.sha],
      current.pr.state === "closed",
      current.pr.head.sha,
    );
    const remote = {
      pullRequest: async () => current.pr,
      comparison: async () => ({ before: "c".repeat(40), blobs: {} }),
      contents: async () => ({
        oldFile: { name: "example.ts", contents: "before" },
        newFile: { name: "example.ts", contents: "after" },
      }),
    };
    await recordPrHunks(
      storage,
      remote,
      id,
      "me",
      { ...current, ...gitHubPatch(current.patch) },
      beginHunkGeneration(storage, reviewIdFor(storage, id), "pr"),
    );
  }

  /**
   * Record my review, then move the clock on by 1 ms.
   *
   * Biff stamps the review with the time it saved it, and a refresh that starts at that same
   * time leaves the review alone. Moving on means the next refresh reads it from GitHub.
   */
  async function publish(state = "APPROVED", head = current.pr.head.sha, version?: number) {
    const review = {
      id: reviews.length + 1,
      user: { login: "me" },
      body: "Reviewed",
      html_url: "https://github.com/example/repo/pull/1",
      state,
      commit_id: head,
      submitted_at: "2026-11-06T10:00:00Z",
    };
    reviewRequested = false;
    reviews.push(review);
    inbox.recordReview(id, review, version === undefined ? undefined : { head, version });
    setSystemTime(new Date(Date.now() + 1));
  }

  test("first inventory is not new work", () => {
    // Given a tracked PR whose first complete comparison is known
    // When its Todo eligibility is read without an outstanding request
    const item = inbox.list("requested").prs[0];

    // Then initial discovery does not invent work
    expect(inboxMatches(item, "todo")).toEqual(false);
  });

  test("new reviewable hunks return an approved PR to Todo", async () => {
    // Given my completed approval without checking every hunk
    await publish();

    // When a later head changes reviewable code
    current = comparison(nextHead, "changed");
    await inbox.refresh("requested");

    // Then this is new work independently of requests, messages, or follow-ups
    expect(inboxMatches(inbox.list("requested").prs[0], "todo")).toEqual(true);
  });

  test("an unchanged rebase does not return a reviewed PR to Todo", async () => {
    // Given a completed review
    await publish();

    // When only the commit identity changes
    current = comparison(nextHead, "after");
    await inbox.refresh("requested");

    // Then unchanged unchecked hunks do not become new work
    expect(inboxMatches(inbox.list("requested").prs[0], "todo")).toEqual(false);
  });

  test("auto-reviewed file changes do not wake snooze", async () => {
    // Given a completed review and a snoozed PR
    await publish();
    inbox.act(id, { action: "snooze" });
    const deadline = inbox.list("requested").prs[0].personal.snoozeUntil;

    // When the next comparison adds only a lockfile change
    current = {
      ...comparison(nextHead, "after"),
      patch: current.patch + patch("yarn.lock", "generated"),
      pr: { ...current.pr, head: { sha: nextHead, ref: "feature" }, changed_files: 2 },
    };
    await inbox.refresh("requested");

    // Then the snooze remains intact
    expect(inbox.list("requested").prs[0].personal.snoozeUntil).toEqual(deadline);
  });

  test("new reviewable changes unsnooze the PR", async () => {
    // Given a reviewed PR snoozed for one day
    await publish();
    inbox.act(id, { action: "snooze" });

    // When reviewable code changes
    current = comparison(nextHead, "changed");
    await inbox.refresh("requested");

    // Then it is active immediately
    expect(inbox.list("requested").prs[0].personal.snoozeUntil).toEqual(0);
  });

  test("manual archive still hides new code", async () => {
    // Given a reviewed PR explicitly archived
    await publish();
    await inbox.save(id, { action: "archive" });

    // When the PR changes
    current = comparison(nextHead, "changed");
    await inbox.refresh("requested");

    // Then new changes do not override the manual archive
    expect(inboxMatches(inbox.list("requested").prs[0], "todo")).toEqual(false);
  });

  test("code changes after requested changes get their own attention", async () => {
    // Given my review requesting changes
    await publish("CHANGES_REQUESTED");

    // When the author changes code without re-requesting me
    current = comparison(nextHead, "changed");
    await inbox.refresh("requested");

    // Then the attention retains my prior review's context
    expect(newChangesStatus(storage.db, id)).toMatchObject({
      viewerNewChanges: true,
      previousReviewState: "CHANGES_REQUESTED",
    });
  });

  test("code changes after a comment-only review also become work", async () => {
    // Given a completed comment-only review
    await publish("COMMENTED");

    // When the author updates code
    current = comparison(nextHead, "changed");
    await inbox.refresh("requested");

    // Then Todo includes the newly changed code
    expect(inboxMatches(inbox.list("requested").prs[0], "todo")).toEqual(true);
  });

  test("new code without a previous completed review does not create attention", async () => {
    // Given a PR I have not reviewed
    // When the author updates it
    current = comparison(nextHead, "changed");
    await inbox.refresh("requested");

    // Then tracking alone does not make its pushes my responsibility
    expect(inboxMatches(inbox.list("requested").prs[0], "todo")).toEqual(false);
  });

  test("a comment-only review clears existing new-change attention", async () => {
    // Given new reviewable changes after my approval
    await publish();
    current = comparison(nextHead, "changed");
    await inbox.refresh("requested");

    // When GitHub acknowledges my comment-only review on this version
    await publish("COMMENTED");

    // Then the pending new-code work is complete
    expect(newChangesStatus(storage.db, id).viewerNewChanges).toEqual(false);
  });

  test("explicit acknowledgment clears only its displayed version", async () => {
    // Given pending changes on the current head
    await publish();
    current = comparison(nextHead, "changed");
    await inbox.refresh("requested");
    const version = newChangesStatus(storage.db, id).newChangesVersion!;

    // When I explicitly mark those changes reviewed
    await acknowledgeNewChanges(storage, id, "me", { head: nextHead, version });

    // Then the boolean is cleared without publishing a GitHub review
    expect(newChangesStatus(storage.db, id).viewerNewChanges).toEqual(false);
  });

  test("another push defeats an older explicit acknowledgment", async () => {
    // Given pending changes whose acknowledgment was prepared
    await publish();
    current = comparison(nextHead, "changed");
    await inbox.refresh("requested");
    const version = newChangesStatus(storage.db, id).newChangesVersion!;
    // And a newer comparison with additional code, even at the same head after a base update
    current = {
      ...comparison(nextHead, "changed again"),
      pr: { ...current.pr, base: { sha: "d".repeat(40), ref: "main" } },
    };
    await inbox.refresh("requested");

    // When an old acknowledgment arrives
    const attempt = acknowledgeNewChanges(storage, id, "me", { head: nextHead, version });

    // Then it cannot clear unseen changes
    await expect(attempt).rejects.toThrow("The PR changed");
  });

  test("a review receipt in flight cannot clear a later comparison", async () => {
    // Given a review submitted against the first head and version
    await publish();
    // And new code reconciled before GitHub's response arrives
    current = comparison(nextHead, "changed");
    await inbox.refresh("requested");

    // When the older review succeeds
    await publish("COMMENTED", firstHead, 0);

    // Then the newer work is still pending
    expect(newChangesStatus(storage.db, id).viewerNewChanges).toEqual(true);
  });

  test("replaying the same review receipt never acknowledges a later push", async () => {
    // Given my acknowledged review followed by new code
    await publish();
    current = comparison(nextHead, "changed");
    await inbox.refresh("requested");

    // When an old publication receipt is retried
    inbox.recordReview(id, reviews[0]);

    // Then attention survives the replay
    expect(newChangesStatus(storage.db, id).viewerNewChanges).toEqual(true);
  });

  test("checking all hunks does not implicitly acknowledge the PR", async () => {
    // Given pending reviewable changes
    await publish();
    current = comparison(nextHead, "changed");
    await inbox.refresh("requested");
    const review = queryReviewByAlias(storage.db, id)!;
    const hunks = storage.db
      .query<{ path: string; hash: string; old_line: number; new_line: number }, [string, string]>(
        "SELECT * FROM logical_hunks WHERE review_id=? AND pr_head=?",
      )
      .all(review.id, nextHead);

    // When every current hunk is checked
    await updateHunkApprovals(
      storage,
      reviewIdFor(storage, id),
      hunks.map((hunk) => ({
        identity: {
          path: hunk.path,
          hash: hunk.hash,
          oldLine: hunk.old_line,
          newLine: hunk.new_line,
          duplicate: false,
        },
        reviewed: true,
      })),
      nextHead,
    );
    await hunkApprovals(storage, reviewIdFor(storage, id));

    // Then completion still needs an explicit acknowledgment or submitted review
    expect(newChangesStatus(storage.db, id).viewerNewChanges).toEqual(true);
  });

  test("new changes on a completed PR do not become Todo", async () => {
    // Given a completed review
    await publish();

    // When the final closed comparison differs
    current = {
      ...comparison(nextHead, "changed"),
      pr: { ...current.pr, state: "closed", head: { sha: nextHead, ref: "feature" } },
    };
    await inbox.refresh("requested");

    // Then completed work does not acquire new review attention
    expect(newChangesStatus(storage.db, id).viewerNewChanges ?? false).toEqual(false);
  });

  test("repeated unchanged refreshes do not undo a later snooze", async () => {
    // Given new changes that I explicitly snoozed after discovery
    await publish();
    current = comparison(nextHead, "changed");
    await inbox.refresh("requested");
    inbox.act(id, { action: "snooze" });
    const deadline = inbox.list("requested").prs[0].personal.snoozeUntil;

    // When the same comparison is refreshed again
    await inbox.refresh("requested");

    // Then the existing flag alone does not repeatedly wake the snooze
    expect(inbox.list("requested").prs[0].personal.snoozeUntil).toEqual(deadline);
  });

  test("implicit empty reviews from standalone inline comments do not clear attention", async () => {
    // Given pending reviewable code after approval
    await publish();
    current = comparison(nextHead, "changed");
    await inbox.refresh("requested");
    // And GitHub's implicit review for a standalone inline comment
    reviews.push({
      id: 2,
      user: { login: "me" },
      body: "",
      html_url: "https://github.com/example/repo/pull/1",
      state: "COMMENTED",
      commit_id: nextHead,
      submitted_at: "2026-11-06T11:00:00Z",
    });

    // When the discussion refresh discovers that implicit review
    await inbox.refresh("requested");

    // Then posting an ordinary inline comment has not acknowledged the PR
    expect(newChangesStatus(storage.db, id).viewerNewChanges).toEqual(true);
  });

  test("an explicit inline-only review can clear attention", async () => {
    // Given pending changes after my approval
    await publish();
    current = comparison(nextHead, "changed");
    await inbox.refresh("requested");
    const review = {
      id: 2,
      user: { login: "me" },
      body: "",
      html_url: "https://github.com/example/repo/pull/1",
      state: "COMMENTED",
      commit_id: nextHead,
      submitted_at: "2026-11-06T11:00:00Z",
    };
    reviews.push(review);

    // When Biff receives the explicit review submission receipt
    inbox.recordReview(id, review);
    await inbox.refresh("requested");

    // Then the empty summary does not prevent acknowledgment
    expect(newChangesStatus(storage.db, id).viewerNewChanges).toEqual(false);
  });

  test("incomplete comparisons preserve the previous inventory and snooze", async () => {
    // Given a snoozed reviewed PR
    await publish();
    inbox.act(id, { action: "snooze" });
    const deadline = inbox.list("requested").prs[0].personal.snoozeUntil;

    // When a truncated diff omits one of GitHub's reported changed files
    current = {
      ...comparison(nextHead, "changed"),
      pr: { ...current.pr, head: { sha: nextHead, ref: "feature" }, changed_files: 2 },
    };
    await inbox.refresh("requested");

    // Then incomplete evidence cannot wake the review
    expect(inbox.list("requested").prs[0].personal.snoozeUntil).toEqual(deadline);
  });

  test("a historical hunk becoming present again is new work without a new row", async () => {
    // Given two previously seen comparisons, with the newer one acknowledged
    await publish();
    current = comparison(nextHead, "changed");
    await inbox.refresh("requested");
    await acknowledgeNewChanges(storage, id, "me", { head: nextHead, version: 1 });

    // When the old hunk returns in a later comparison
    current = comparison("d".repeat(40), "after");
    await inbox.refresh("requested");

    // Then reusing its historical identity still creates attention
    expect(newChangesStatus(storage.db, id).viewerNewChanges).toEqual(true);
  });

  test("a held API review submission cannot acknowledge a newer base comparison", async () => {
    // Given pending changes and an explicit review held at GitHub
    await publish();
    current = comparison(nextHead, "changed");
    await inbox.refresh("requested");
    const held = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    github.login = "me";
    const submit = github.submitReview.bind(github);
    github.submitReview = async (...args) => {
      started.resolve();
      await held.promise;
      return submit(...args);
    };
    const api = createApi({ ...testServices(storage, github, "me"), inbox });
    const submitted = apiClient(api).pr.submitReview.mutate({
      pr: { repo: "example/repo", number: 1 },
      event: "COMMENT",
      commitId: nextHead,
      body: "Reviewed",
      comments: [],
    });
    await started.promise;

    // When new reviewable edits appear at the same head after a base update, before publication completes
    current = {
      ...comparison(nextHead, "newer"),
      pr: { ...current.pr, base: { sha: "d".repeat(40), ref: "main" } },
    };
    await inbox.refresh("requested");
    held.resolve();
    await submitted;

    // Then the API's admission version protects the newer code from the older receipt
    expect(newChangesStatus(storage.db, id).viewerNewChanges).toEqual(true);
  });

  test("a Comment review enters Waiting with the review's submission time", async () => {
    // Given an open PR on its current comparison
    // When I submit a Comment review
    await publish("COMMENTED");
    // Then the author handoff uses the existing latest-review timestamp
    expect(inbox.list("requested").prs[0]).toMatchObject({
      waitingOnAuthor: true,
      waitingSince: "2026-11-06T10:00:00Z",
    });
  });

  test("a Request changes review enters the Waiting filter", async () => {
    // Given an open PR on its current comparison
    // When I request changes
    await publish("CHANGES_REQUESTED");
    // Then it is available as work waiting on the author
    expect(inboxMatches(inbox.list("requested").prs[0], "waiting")).toEqual(true);
  });

  test("Waiting alone is not Todo", async () => {
    // Given my review has handed the PR back to the author
    await publish("COMMENTED");
    // When the queue checks my remaining work
    const item = inbox.list("requested").prs[0];
    // Then a handoff does not itself need my attention
    expect(inboxMatches(item, "todo")).toEqual(false);
  });

  /** My approval before I requested changes at 10:00. */
  function earlierApproval(): GitHubComment {
    return {
      id: 102,
      user: { login: "me" },
      body: "",
      state: "APPROVED",
      commit_id: firstHead,
      html_url: current.pr.html_url,
      submitted_at: "2026-11-06T09:00:00Z",
    };
  }

  test("Waiting follows a later change request even when its GitHub ID is lower", async () => {
    // Given Biff already follows my approval
    const approval = earlierApproval();
    reviews.push(approval);
    await inbox.refresh("requested");
    // When I submit my earlier draft as a change request after the approval
    reviews.push({
      ...approval,
      id: 101,
      state: "CHANGES_REQUESTED",
      submitted_at: "2026-11-06T10:00:00Z",
    });
    await inbox.refresh("requested");
    // Then the PR waits on the author from the time I requested changes
    expect(inbox.list("requested").prs[0]).toMatchObject({
      waitingOnAuthor: true,
      waitingSince: "2026-11-06T10:00:00Z",
    });
  });

  test("an older receipt with a higher GitHub ID cannot clear new changes", async () => {
    // Given I requested changes
    await publish("CHANGES_REQUESTED");
    // And a base update changed the comparison at the same head
    current = {
      ...comparison(firstHead, "changed"),
      pr: { ...current.pr, base: { sha: "d".repeat(40), ref: "main" } },
    };
    await inbox.refresh("requested");
    // When Biff receives a delayed approval for that head
    inbox.recordReview(id, {
      ...reviews[0],
      id: 2,
      state: "APPROVED",
      submitted_at: "2026-11-06T09:00:00Z",
    });
    // Then I still need to review the author's changes
    expect(newChangesStatus(storage.db, id)).toMatchObject({
      viewerNewChanges: true,
      previousReviewState: "CHANGES_REQUESTED",
    });
  });

  test.each(["receipt", "import"])(
    "an undated repeat %s preserves the start of Waiting",
    async (source) => {
      // Given I approved the PR at 09:00
      const approval = earlierApproval();
      reviews.push(approval);
      inbox.recordReview(id, approval);
      // And I requested changes at 10:00
      const request = {
        ...approval,
        id: 103,
        state: "CHANGES_REQUESTED",
        submitted_at: "2026-11-06T10:00:00Z",
      };
      inbox.recordReview(id, request);
      setSystemTime(new Date(Date.now() + 1));
      // When GitHub returns the same change request without its submission time
      const undated = { ...request, submitted_at: undefined };
      if (source === "receipt") inbox.recordReview(id, undated);
      else {
        reviews.push(undated);
        await inbox.refresh("requested");
      }
      // Then the PR still waits on the author from 10:00
      expect(inbox.list("requested").prs[0].waitingSince).toEqual(request.submitted_at);
    },
  );

  test("an undated approval does not supersede a dated change request", async () => {
    // Given I requested changes at 10:00
    await publish("CHANGES_REQUESTED");
    // When GitHub also returns an approval without a submission time
    reviews.push({ ...reviews[0], id: 2, state: "APPROVED", submitted_at: undefined });
    await inbox.refresh("requested");
    // Then the dated request still determines Waiting
    expect(inbox.list("requested").prs[0].waitingSince).toEqual("2026-11-06T10:00:00Z");
  });

  test("a higher GitHub ID breaks a tie between submission times", async () => {
    // Given a PR waiting on the author
    await publish("CHANGES_REQUESTED");
    // When I approve the PR in the same second
    await publish("APPROVED");
    // Then the previous handoff is complete
    expect(inboxMatches(inbox.list("requested").prs[0], "waiting")).toEqual(false);
  });

  test("an unchanged rebase retains Waiting", async () => {
    // Given a PR waiting after my Comment review
    await publish("COMMENTED");
    // When its SHA changes without reviewable edits
    current = comparison(nextHead, "after");
    await inbox.refresh("requested");
    // Then the author still owns the next step
    expect(inboxMatches(inbox.list("requested").prs[0], "waiting")).toEqual(true);
  });

  test("new reviewable changes end Waiting", async () => {
    // Given a PR waiting after I requested changes
    await publish("CHANGES_REQUESTED");
    // When the author changes reviewable code
    current = comparison(nextHead, "changed");
    await inbox.refresh("requested");
    // Then the previous waiting cycle has ended
    expect(inboxMatches(inbox.list("requested").prs[0], "waiting")).toEqual(false);
  });

  test("a re-review request ends Waiting without a push", async () => {
    // Given a PR waiting after my review
    await publish("COMMENTED");
    // When the author requests my review again on the same head
    reviewRequested = true;
    await inbox.refresh("requested");
    // Then GitHub's request returns responsibility to me
    expect(inboxMatches(inbox.list("requested").prs[0], "todo")).toEqual(true);
  });

  test("a fresh review of the updated version starts another waiting cycle", async () => {
    // Given a handoff ended by the author's changes
    await publish("COMMENTED");
    // And the current comparison includes those changes
    current = comparison(nextHead, "changed");
    await inbox.refresh("requested");
    // When I submit a Comment review covering that version
    await publish("COMMENTED", nextHead, 1);
    // Then the new review establishes a new handoff
    expect(inboxMatches(inbox.list("requested").prs[0], "waiting")).toEqual(true);
  });

  test("a stale review receipt cannot establish Waiting over newer changes", async () => {
    // Given new code after my original review
    await publish("CHANGES_REQUESTED");
    // And a newer comparison is already known
    current = comparison(nextHead, "changed");
    await inbox.refresh("requested");
    // When a held Comment review of the old version succeeds
    await publish("COMMENTED", firstHead, 0);
    // Then the newer work cannot be handed back to the author unseen
    expect(inboxMatches(inbox.list("requested").prs[0], "waiting")).toEqual(false);
  });

  test("a remote Comment review establishes Waiting on discussion refresh", async () => {
    // Given an open PR reviewed directly on GitHub
    reviews.push({
      id: 1,
      user: { login: "me" },
      body: "Please adjust this",
      state: "COMMENTED",
      commit_id: firstHead,
      html_url: current.pr.html_url,
    });
    // When the complete discussion is refreshed
    await inbox.refresh("requested");
    // Then remote review submissions establish the same handoff as Biff submissions
    expect(inboxMatches(inbox.list("requested").prs[0], "waiting")).toEqual(true);
  });

  test("a standalone inline comment's implicit empty review does not establish Waiting", async () => {
    // Given GitHub's implicit receipt for an ordinary inline comment
    reviews.push({
      id: 1,
      user: { login: "me" },
      body: "",
      state: "COMMENTED",
      commit_id: firstHead,
      html_url: current.pr.html_url,
    });
    // When the discussion refresh discovers it
    await inbox.refresh("requested");
    // Then an ordinary comment does not hand off the PR
    expect(inboxMatches(inbox.list("requested").prs[0], "waiting")).toEqual(false);
  });

  test("an explicit inline-only review establishes Waiting", () => {
    // Given a submitted review with inline comments but no summary
    const review = {
      id: 1,
      user: { login: "me" },
      body: "",
      state: "COMMENTED",
      commit_id: firstHead,
      html_url: current.pr.html_url,
    };
    reviews.push(review);
    // When Biff receives its explicit publication receipt
    inbox.recordReview(id, review);
    // Then the explicit submission is enough to establish the handoff
    expect(inboxMatches(inbox.list("requested").prs[0], "waiting")).toEqual(true);
  });

  test("unsnoozing restores Waiting without discarding the handoff", async () => {
    // Given a PR waiting on the author
    await publish("COMMENTED");
    // When I snooze and later unsnooze it
    inbox.act(id, { action: "snooze" });
    inbox.act(id, { action: "unsnooze" });
    // Then the handoff is still available
    expect(inboxMatches(inbox.list("requested").prs[0], "waiting")).toEqual(true);
  });

  test("manual Archive hides Waiting", async () => {
    // Given a PR waiting on the author
    await publish("COMMENTED");
    // When I archive it
    await inbox.save(id, { action: "archive" });
    // Then Waiting respects the same manual override as Todo
    expect(inboxMatches(inbox.list("requested").prs[0], "waiting")).toEqual(false);
  });

  test("a held review of an older base version cannot re-enter Waiting at the same head", async () => {
    // Given my initial handoff and a later author update
    await publish("COMMENTED");
    // And the next head has been reconciled
    current = comparison(nextHead, "changed");
    await inbox.refresh("requested");
    // And a base update creates newer reviewable work at that same head
    current = {
      ...comparison(nextHead, "newer"),
      pr: { ...current.pr, base: { sha: "d".repeat(40), ref: "main" } },
    };
    await inbox.refresh("requested");
    // When the held review of the previous comparison succeeds
    await publish("COMMENTED", nextHead, 1);
    // Then matching head identity alone cannot establish a handoff
    expect(inboxMatches(inbox.list("requested").prs[0], "waiting")).toEqual(false);
  });

  test("deleting the handoff review ends Waiting even if an older review remains", async () => {
    // Given my first review already put the PR in Waiting
    await publish("COMMENTED");
    // And I then request changes
    await publish("CHANGES_REQUESTED");
    // When GitHub removes that latest review
    reviews.pop();
    await inbox.refresh("requested");
    // Then the older review cannot continue the handoff
    expect(inboxMatches(inbox.list("requested").prs[0], "waiting")).toEqual(false);
  });

  test("dismissal ends the existing review's Waiting cycle", async () => {
    // Given a PR waiting after I requested changes
    await publish("CHANGES_REQUESTED");
    // When that same review is dismissed on GitHub
    reviews[0].state = "DISMISSED";
    await inbox.refresh("requested");
    // Then the review ID staying the same cannot preserve its old handoff
    expect(inboxMatches(inbox.list("requested").prs[0], "waiting")).toEqual(false);
  });

  test("a follow-up refresh before classification keeps the push's new changes", async () => {
    // Given a follow-up flag on the first head's hunk
    const [hunk] = await identifyHunks(parsePatch(current.patch));
    await followUpHunk(storage, reviewIdFor(storage, id), "pr", hunk, firstHead, true);
    // And my completed review of the first head
    await publish();
    // And a push that changes reviewable code
    current = comparison(nextHead, "changed");
    // And an inbox refresh whose thread sync does nothing, as while the review job classifies the hunks
    const source = new FakeGitHub();
    source.add(summary(current, reviews), activityOf(), {
      discoverable: false,
      patch: current.patch,
    });
    const refresher = openInbox(storage, "me", source);
    await refresher.refresh("requested");
    await refresher.drain();

    // When the review job records the new head's classified comparison
    await reconcile();

    // Then the push is new work
    expect(storage.db.query("SELECT new_changes FROM pr_user_state WHERE id=?").get(id)).toEqual({
      new_changes: 1,
    });
  });

  test("flagging a hunk on a reviewed PR is not new work", async () => {
    // Given my completed review of the current head's classified comparison
    await publish();
    // And a follow-up flag on that head's hunk
    const [hunk] = await identifyHunks(parsePatch(current.patch));
    await followUpHunk(storage, reviewIdFor(storage, id), "pr", hunk, firstHead, true);

    // When the same head is classified again
    await reconcile();

    // Then the flag has not created new changes
    expect(storage.db.query("SELECT new_changes FROM pr_user_state WHERE id=?").get(id)).toEqual({
      new_changes: 0,
    });
  });

  test("marking the author's changes reviewed hands the PR back to them", async () => {
    // Given my Request changes review
    await publish("CHANGES_REQUESTED");
    // And the author's update has been observed
    current = comparison(nextHead, "changed");
    await inbox.refresh("requested");
    // When I mark the new changes reviewed without another review
    await inbox.acknowledgeChanges(id, inbox.newChangesVersion(id, nextHead));
    // Then the PR waits on the author again
    expect(inboxMatches(inbox.list("requested").prs[0], "waiting")).toEqual(true);
  });

  test("flagging a hunk from a stale view doesn't make the next push new work", async () => {
    // Given my completed review of the first head
    await publish();
    // And a push that keeps the same hunk, which Biff classified
    current = comparison(nextHead, "after");
    await reconcile();
    // And I flag that hunk from a page still showing the first head
    const [hunk] = await identifyHunks(parsePatch(current.patch));
    await followUpHunk(storage, reviewIdFor(storage, id), "pr", hunk, firstHead, true);

    // When another push keeps the same hunk and Biff classifies it
    current = comparison("d".repeat(40), "after");
    await reconcile();

    // Then the push brought no new work
    expect(storage.db.query("SELECT new_changes FROM pr_user_state WHERE id=?").get(id)).toEqual({
      new_changes: 0,
    });
  });
});

/** Small complete comparisons exercise classification rather than faking its output. */
function comparison(head: string, added: string): PullRequestDiff {
  return {
    pr: {
      number: 1,
      title: "Review me",
      body: "",
      html_url: "https://github.com/example/repo/pull/1",
      state: "open",
      draft: false,
      user: { login: "author" },
      head: { sha: head, ref: "feature" },
      base: { sha: "c".repeat(40), ref: "main" },
      changed_files: 1,
    },
    commits: [],
    commit: "all",
    patch: patch("example.ts", added),
  };
}

/** A single text edit makes unchanged-head and content changes easy to distinguish. */
function patch(path: string, added: string): string {
  return `diff --git a/${path} b/${path}\nindex 1234567..7654321 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-before\n+${added}\n`;
}

/** Dashboard timestamps are invalidation hints, never acknowledgments. */
/** The PR's summary; GitHub moves `updatedAt` whenever its head or a review changes. */
function summary(current: PullRequestDiff, reviews: GitHubComment[]): PullRequestSummary {
  return {
    number: 1,
    title: current.pr.title,
    url: current.pr.html_url,
    repository: { nameWithOwner: "example/repo" },
    author: { login: "author" },
    isDraft: false,
    updatedAt: `${current.pr.head.sha} ${reviews.map((review) => `${review.id}:${review.state}`).join(",")}`,
  };
}
