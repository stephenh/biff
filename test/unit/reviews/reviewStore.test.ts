import { reviewIdFor } from "../../support/reviewIds";
import {
  markCommentsRead,
  commentReadsByAlias,
} from "../../../src/server/reviews/reviewCommentReads";
import { findOrCreateLocalReview } from "../../../src/server/reviews/localReviews";
import { closeReview, recordPullRequest } from "../../../src/server/reviews/reviews";
import type { LocalSnapshot } from "../../../src/shared/workingCopies/workingCopies";
import type { ReviewId } from "../../../src/shared/reviews/reviews";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { Storage } from "../../../src/server/database/storage";
import { queryReviewMetadata } from "../../../src/server/stores/reviewStore";

describe("reviewStore", () => {
  let directory: string;
  let storage: Storage;
  let id: ReviewId;
  const metadata = {
    pr: "example/repo/1",
    local: { workingCopy: "workingCopy", bookmark: "" },
    closed: false,
    // Linking the PR moves the version past both reviews' versions, so 0 and 0 become 1
    discussionVersion: 1,
    commits: ["second", "first"],
    changes: ["change-two", "change-one"],
    bookmarkTips: ["outside-range", "first"],
    prHeads: ["first", "second"],
    commentReads: ["inline:42", "review:9", "general:1"],
  };

  beforeEach(async () => {
    directory = await mkdtemp("/tmp/opencode/biff-review-metadata-");
    storage = new Storage(`${directory}/biff.sqlite`);
    // The bookmark's first snapshot has its tip outside the selected commits; the second's is "first"
    await findOrCreateLocalReview(storage, snapshot("outside-range"));
    id = (await findOrCreateLocalReview(storage, snapshot("first"))).id;
    // The PR's head "first" matches the bookmark tip, so recording it links the PR to the review
    await recordPullRequest(storage, metadata.pr, [], false, "first");
    await recordPullRequest(storage, metadata.pr, [], false, "second");
    await markCommentsRead(storage, id, metadata.commentReads);
  });
  afterEach(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  test("identity and independent history membership survive restart", async () => {
    // Given local and PR history with a bookmark tip outside the selected range
    // When another startup reads the relational metadata
    await reopen();

    // Then every history retains its original membership and ordering
    expect(queryReviewMetadata(storage.db, id)).toEqual({ id, ...metadata });
  });

  test("read acknowledgements use relational receipts after restart", async () => {
    // Given existing receipts for inline comments, submitted reviews, and general comments

    // When a duplicate and a new acknowledgement are saved through the PR alias
    await markCommentsRead(storage, reviewIdFor(storage, metadata.pr), ["inline:42", "general:2"]);
    await reopen();

    // Then the synchronous dashboard projection sees each receipt exactly once
    expect(commentReadsByAlias(storage, metadata.pr)).toEqual([
      ...metadata.commentReads,
      "general:2",
    ]);
  });

  test("unrelated saves preserve synthetic history and receipt IDs", async () => {
    // Given persisted child rows
    const before = storage.db.query("SELECT * FROM review_commits ORDER BY id").all();
    const receipts = storage.db.query("SELECT * FROM review_comment_reads ORDER BY id").all();

    // When an unrelated review lifecycle field changes
    await closeReview(storage, reviewIdFor(storage, metadata.pr));

    // Then the existing relational identities remain stable
    expect(storage.db.query("SELECT * FROM review_commits ORDER BY id").all()).toEqual(before);
    expect(storage.db.query("SELECT * FROM review_comment_reads ORDER BY id").all()).toEqual(
      receipts,
    );
  });

  test("a receipt failure commits none of the batch's receipts", async () => {
    // Given a new review whose receipt writes are rejected
    const reviewId = reviewIdFor(storage, "example/repo/2");
    storage.db.exec(
      "CREATE TRIGGER reject_receipt BEFORE INSERT ON review_comment_reads BEGIN SELECT RAISE(ABORT, 'rejected'); END",
    );

    // When the review cannot persist its first acknowledgements
    await markCommentsRead(storage, reviewId, ["general:2", "general:3"]).catch(() => {});

    // Then none of them is committed
    expect(
      storage.db
        .query("SELECT receipt_key FROM review_comment_reads WHERE review_id=?")
        .all(reviewId),
    ).toEqual([]);
  });

  /** Reopen the physical database to verify durable state rather than cached service objects. */
  async function reopen() {
    await storage.close();
    storage = new Storage(`${directory}/biff.sqlite`);
  }
});

/** A snapshot of the bookmark's commits "second" and "first", with its tip at `tip`. */
function snapshot(tip: string): LocalSnapshot {
  const revisions = [revision("second", "change-two"), revision("first", "change-one")];
  return {
    workingCopy: { id: "workingCopy", path: "/workingCopy", name: "WorkingCopy" },
    bookmark: "",
    selected: revisions[0],
    revisions,
    bookmarkTip: revision(tip, `change-${tip}`),
    patch: "",
  };
}

/** One commit of a snapshot. */
function revision(commit: string, change: string) {
  return {
    commit_id: commit,
    change_id: change,
    description: "Review",
    author: { name: "Author", email: "author@example.com", timestamp: "today" },
  };
}
