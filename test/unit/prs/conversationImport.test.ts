import { reviewIdFor } from "../../support/reviewIds";
import { markCommentsRead } from "../../../src/server/reviews/reviewCommentReads";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Storage } from "../../../src/server/database/storage";
import {
  queryPullRequestRow,
  queryPullRequestStatus,
  updateStatus,
} from "../../../src/server/stores/prStore";
import { storeSummary } from "../../../src/server/prs/prs";
import { conversationEvents } from "../../../src/server/prs/prConversation";
import { importConversation, saveCommentReceipt } from "../../../src/server/prs/conversationImport";
import { saveReviewReceipt } from "../../../src/server/prs/prReviews";
import type { GitHubComment } from "../../../src/shared/reviews/githubComments";

describe("conversationImport", () => {
  let storage: Storage;
  const pr = "example/repo/1";
  const summary = {
    number: 1,
    title: "PR",
    url: "https://github.com/example/repo/pull/1",
    repository: { nameWithOwner: "example/repo" },
    author: { login: "author" },
    isDraft: false,
    updatedAt: "2026-10-26T00:00:00Z",
  };
  const status = { head: "head", reviewDecision: "APPROVED", checks: "Passing" };

  beforeEach(() => {
    storage = new Storage(":memory:");
    storeSummary(storage.db, summary);
  });
  afterEach(async () => {
    await storage.close();
  });

  test("comments and reviews with overlapping GitHub IDs stay distinct", () => {
    // Given an issue comment, an inline comment, and a submitted review with the same remote ID
    const conversation = {
      comments: [comment(1, "General feedback")],
      inline: [comment(1, "Inline feedback")],
      reviews: [{ ...comment(1, "Approved"), state: "APPROVED", submitted_at: "today" }],
    };

    // When a complete snapshot is saved
    updateStatus(storage.db, pr, status, "me", 0);
    importConversation(storage.db, pr, conversation, Date.now());

    // Then the projection preserves each remote namespace and conversation
    expect(conversationEvents(storage.db, pr)).toEqual([
      { key: "general:1", actor: "reviewer", at: "today", kind: "reply", thread: "general" },
      { key: "inline:1", actor: "reviewer", at: "today", kind: "reply", thread: "inline:1" },
      { key: "review:1", actor: "reviewer", at: "today", kind: "review", hasBody: true },
    ]);
  });

  test("general comments share an unanchored conversation that progress updates preserve", async () => {
    // Given two top-level PR comments
    importConversation(
      storage.db,
      pr,
      {
        comments: [comment(1, "First"), comment(2, "Second")],
        inline: [],
        reviews: [],
      },
      Date.now(),
    );

    // When an unrelated read acknowledgement saves the same review
    await markCommentsRead(storage, reviewIdFor(storage, pr), ["general:1"]);

    // Then both messages remain in the single general thread without a fake file anchor
    expect(
      storage.db
        .query(`SELECT t.discussion_kind,m.body,a.path FROM review_messages m
      JOIN review_threads t ON t.id=m.thread_id LEFT JOIN thread_anchors a ON a.thread_id=t.id ORDER BY m.github_id`)
        .all(),
    ).toEqual([
      { discussion_kind: "general", body: "First", path: null },
      { discussion_kind: "general", body: "Second", path: null },
    ]);
  });

  test("refreshes update message text without replacing its synthetic identity", () => {
    // Given a persisted comment
    saveCommentReceipt(storage.db, pr, comment(1, "Before"), "issue_comment");
    const before = storage.db.query<{ id: string }, []>("SELECT id FROM review_messages").get()!;

    // When GitHub returns edited text to an import that starts after that receipt
    importConversation(
      storage.db,
      pr,
      { comments: [comment(1, "After")], inline: [], reviews: [] },
      Date.now() + 1,
    );

    // Then the original local message identity survives
    expect(storage.db.query("SELECT id,body FROM review_messages").all()).toEqual([
      { id: before.id, body: "After" },
    ]);
  });

  test("submitted reviews persist decisions and bodies while pending reviews stay out of activity", () => {
    // Given an approved review and an unsubmitted review
    const conversation = {
      comments: [],
      inline: [],
      reviews: [
        { ...comment(1, "Looks good"), state: "APPROVED" },
        { ...comment(2, "Draft feedback"), state: "PENDING" },
      ],
    };

    // When the snapshot is stored
    updateStatus(storage.db, pr, status, "me", 0);
    importConversation(storage.db, pr, conversation, Date.now());

    // Then only the submitted review contributes activity
    expect(conversationEvents(storage.db, pr)).toEqual([
      { key: "review:1", actor: "reviewer", at: "", kind: "review", hasBody: true },
    ]);
    expect(
      storage.db.query("SELECT github_id,state,body FROM pr_reviews ORDER BY github_id").all(),
    ).toEqual([
      { github_id: 1, state: "APPROVED", body: "Looks good" },
      { github_id: 2, state: "PENDING", body: "Draft feedback" },
    ]);
  });

  test("a complete empty snapshot removes unread events but preserves comment history", () => {
    // Given a cached comment
    const conversation = { comments: [comment(1, "Deleted remotely")], inline: [], reviews: [] };
    updateStatus(storage.db, pr, status, "me", 0);
    importConversation(storage.db, pr, conversation, Date.now());

    // When a complete successful remote fetch reports no comments
    importConversation(storage.db, pr, { comments: [], inline: [], reviews: [] }, Date.now());

    // Then history remains but no longer contributes an unread event
    expect(conversationEvents(storage.db, pr)).toEqual([]);
    expect(
      storage.db
        .query("SELECT body,remote_deleted_at IS NOT NULL AS deleted FROM review_messages")
        .all(),
    ).toEqual([{ body: "Deleted remotely", deleted: 1 }]);
  });

  test("a held full fetch cannot discard a newer acknowledged comment", () => {
    // Given a snapshot started before a comment was published
    const startedAt = Date.now();
    // And the newer publication has already been acknowledged
    saveCommentReceipt(storage.db, pr, comment(1, "Just published"), "issue_comment");

    // When the older fetch completes without that comment
    importConversation(storage.db, pr, { comments: [], inline: [], reviews: [] }, startedAt);

    // Then the published comment remains active
    expect(conversationEvents(storage.db, pr)).toEqual([
      { key: "general:1", actor: "reviewer", at: "today", kind: "reply", thread: "general" },
    ]);
  });

  test("comment-only reviews retain an earlier request for changes", () => {
    // Given a request for changes followed by a comment-only review from the same person
    const conversation = {
      comments: [],
      inline: [],
      reviews: [
        {
          ...comment(1, "Please update this"),
          state: "CHANGES_REQUESTED",
          submitted_at: "2026-10-27T01:00:00Z",
        },
        {
          ...comment(2, "One more note"),
          state: "COMMENTED",
          submitted_at: "2026-10-27T02:00:00Z",
        },
      ],
    };

    // When the canonical conversation is saved
    updateStatus(storage.db, pr, { ...status, reviewDecision: "CHANGES_REQUESTED" }, "me", 0);
    importConversation(storage.db, pr, conversation, Date.now());

    // Then comments do not erase the reviewer's requested changes
    expect(savedStatus()?.changeRequesters).toEqual(["reviewer"]);
  });

  test("a later approval replaces the same reviewer's requested changes", () => {
    // Given a persisted change request
    updateStatus(storage.db, pr, status, "me", 0);
    saveReviewReceipt(storage.db, pr, {
      ...comment(1, "Please update this"),
      state: "CHANGES_REQUESTED",
      submitted_at: "2026-10-27T01:00:00Z",
    });

    // When that reviewer subsequently approves
    saveReviewReceipt(storage.db, pr, {
      ...comment(2, "Looks good"),
      user: { login: "Reviewer" },
      state: "APPROVED",
      submitted_at: "2026-10-27T02:00:00Z",
    });

    // Then the earlier requested changes are no longer current, regardless of login casing
    expect(savedStatus()?.changeRequesters).toEqual([]);
  });

  test("a dismissed change request is no longer presented as current", () => {
    // Given a persisted request for changes
    updateStatus(storage.db, pr, status, "me", 0);
    saveReviewReceipt(storage.db, pr, {
      ...comment(1, "Please update this"),
      state: "CHANGES_REQUESTED",
    });

    // When GitHub reports that review dismissed
    saveReviewReceipt(storage.db, pr, { ...comment(1, "Please update this"), state: "DISMISSED" });

    // Then its former author is not listed as currently requesting changes
    expect(savedStatus()?.changeRequesters).toEqual([]);
  });

  test("approvers are reviewers whose latest decision approved, ignoring later comments", () => {
    // Given alice approved and then only commented
    updateStatus(storage.db, pr, status, "me", 0);
    saveReviewReceipt(storage.db, pr, review(1, "alice", "APPROVED", "2026-10-27T01:00:00Z"));
    saveReviewReceipt(storage.db, pr, review(2, "alice", "COMMENTED", "2026-10-27T02:00:00Z"));
    // And bob approved and then requested changes
    saveReviewReceipt(storage.db, pr, review(3, "bob", "APPROVED", "2026-10-27T01:00:00Z"));
    saveReviewReceipt(
      storage.db,
      pr,
      review(4, "bob", "CHANGES_REQUESTED", "2026-10-27T02:00:00Z"),
    );

    // When the PR's status is read
    const approvers = savedStatus()?.approvers;

    // Then only alice approves
    expect(approvers).toEqual(["alice"]);
  });

  /** Read the viewer's saved status for this PR. */
  function savedStatus() {
    return queryPullRequestStatus(storage.db, queryPullRequestRow(storage.db, pr), "me");
  }
});

/** A submitted review by `login` with the given decision. */
function review(id: number, login: string, state: string, submittedAt: string): GitHubComment {
  return { ...comment(id, "Review"), user: { login }, state, submitted_at: submittedAt };
}

/** Supply a GitHub comment without depending on network access. */
function comment(id: number, body: string): GitHubComment {
  return {
    id,
    body,
    user: { login: "reviewer" },
    created_at: "today",
    html_url: `https://github.com/example/repo/pull/1#comment-${id}`,
  };
}
