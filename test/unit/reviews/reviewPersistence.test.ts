import type { ReviewIdentity, ReviewId } from "../../../src/shared/reviews/reviews";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Storage } from "../../../src/server/database/storage";
import {
  commitReview,
  storePullRequest,
  recordPullRequest,
  findOrCreateReview,
} from "../../../src/server/reviews/reviews";
import {
  readDiscussion,
  updateDiscussion,
} from "../../../src/server/discussions/discussionThreads";
import type { ReviewThread } from "../../../src/shared/discussions/discussion";
import { storeLocalSnapshot } from "../../../src/server/reviews/localReviews";
import { queryReviewMetadata } from "../../../src/server/stores/reviewStore";

describe("reviewPersistence", () => {
  let storage: Storage;
  beforeEach(() => {
    storage = new Storage(":memory:");
  });
  afterEach(async () => {
    await storage.close();
  });

  test("refreshing a session with the old PR review ID records its commit on the linked review", async () => {
    // Given an agent session on the PR before Biff links it to the bookmark
    seedLink();
    const remote = await findOrCreateReview(storage, "example/repo/1");
    await commitReview(storage, "workingCopy", "shared", remote.id);
    // And Biff merges the PR review into the local review
    const linked = await recordPullRequest(storage, "example/repo/1", ["shared"], false, "shared");
    // When the session refreshes with the old ID
    const refreshed = await commitReview(storage, "workingCopy", "next", remote.id);
    // Then the session uses the local review and its history includes the new commit
    expect(linked.id).not.toEqual(remote.id);
    expect(refreshed).toEqual(linked.id);
    expect(queryReviewMetadata(storage.db, linked.id).commits).toEqual(["shared", "next"]);
  });

  test("editing one thread does not rewrite an unchanged sibling", async () => {
    // Given two discussion threads and a database rejecting writes to the untouched sibling
    await updateDiscussion(storage, "example/repo/1", (discussion) => {
      discussion.threads.push(thread("edited"), thread("untouched"));
    });
    storage.db
      .exec(`CREATE TRIGGER protect_sibling BEFORE UPDATE ON review_threads WHEN OLD.id='untouched'
      BEGIN SELECT RAISE(ABORT,'unrelated thread write'); END;`);

    // When only the first thread changes
    await updateDiscussion(storage, "example/repo/1", (discussion) => {
      discussion.threads[0].messages[0].body = "Revised";
    });

    // Then its edit is saved alongside the untouched message
    expect(
      (await readDiscussion(storage, "example/repo/1")).threads.map(
        (entry) => entry.messages[0].body,
      ),
    ).toEqual(["Revised", "Original"]);
  });

  test("a failed new discussion edit creates neither identity nor threads", async () => {
    // Given an unknown review scope
    // When an edit fails after changing its in-memory discussion
    await updateDiscussion(storage, "example/repo/1", (discussion) => {
      discussion.threads.push(thread("unsaved"));
      throw new Error("Remote edit failed");
    }).catch(() => {});

    // Then the failed operation leaves no durable review
    expect(storage.db.query("SELECT id FROM reviews").all()).toEqual([]);
  });

  test("linking preserves the IDs of read receipts", async () => {
    // Given separate local and remote identities with matching tip/head evidence
    seedLink();
    storage.db.exec(
      "INSERT INTO review_comment_reads (id,review_id,receipt_key,position) VALUES (50,'local','inline:1',0),(51,'remote','inline:2',0);",
    );

    // When observing the PR joins their review identities
    await recordPullRequest(storage, "example/repo/1", ["shared"], false, "shared");

    // Then remote rows move to the local identity without replacement
    expect(
      storage.db
        .query(
          "SELECT id,review_id,receipt_key,position FROM review_comment_reads ORDER BY position",
        )
        .all(),
    ).toEqual([
      { id: 50, review_id: "local", receipt_key: "inline:1", position: 0 },
      { id: 51, review_id: "local", receipt_key: "inline:2", position: 1 },
    ]);
  });

  test("linking retains unanchored conversations and the pending review", async () => {
    // Given a remote general conversation and a pending review summary with a publication receipt
    seedLink();
    storage.db
      .exec(`INSERT INTO review_threads (id,review_id,kind,resolved,human_change_version,discussion_kind) VALUES ('general','remote','github',0,0,'general');
      INSERT INTO review_messages (id,thread_id,author,body,created_at,sequence) VALUES ('message','general','user','Keep this','today',0);
      INSERT INTO pending_reviews VALUES ('remote',3,'Pending summary','shared');
      INSERT INTO pending_review_receipts VALUES ('remote','publication','123');`);

    // When the PR's review merges into the local review
    await recordPullRequest(storage, "example/repo/1", ["shared"], false, "shared");

    // Then the discussion and the pending review survive the retired parent's deletion
    expect(storage.db.query("SELECT id,review_id FROM review_threads").all()).toEqual([
      { id: "general", review_id: "local" },
    ]);
    expect(storage.db.query("SELECT * FROM pending_reviews").all()).toEqual([
      { review_id: "local", version: 3, body: "Pending summary", commit_id: "shared" },
    ]);
    expect(storage.db.query("SELECT * FROM pending_review_receipts").all()).toEqual([
      { review_id: "local", kind: "publication", token: "123" },
    ]);
    expect(storage.db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  test("a rejected alias redirect rolls back the entire identity merge", async () => {
    // Given linkable identities and a read receipt owned by the PR
    seedLink();
    storage.db
      .exec(`INSERT INTO review_comment_reads (id,review_id,receipt_key,position) VALUES (42,'remote','inline:1',0);
      CREATE TRIGGER reject_redirect BEFORE UPDATE ON review_aliases BEGIN SELECT RAISE(ABORT,'alias rejected'); END;`);

    // When linking fails at the alias redirect after moving dependent entities
    await recordPullRequest(storage, "example/repo/1", ["shared"], false, "shared").catch(() => {});

    // Then all ownership changes rolled back with the redirect
    expect<ReviewIdentity>(await findOrCreateReview(storage, "example/repo/1")).toEqual({
      id: "remote",
      pr: "example/repo/1",
      closed: false,
    });
    expect(storage.db.query("SELECT id,review_id FROM review_comment_reads").all()).toEqual([
      { id: 42, review_id: "remote" },
    ]);
  });

  /**
   * Save a local review "local" whose bookmark tip is "shared", and a PR review "remote" whose head
   * is "shared", without linking them.
   *
   * Use `storeLocalSnapshot` and `storePullRequest` so only the test's call to `recordPullRequest`
   * links the reviews.
   */
  function seedLink(): void {
    const revision = {
      commit_id: "shared",
      change_id: "change",
      description: "Review",
      author: { name: "Author", email: "author@example.com", timestamp: "today" },
    };
    storage.db.transaction(() => {
      storeLocalSnapshot(
        storage.db,
        {
          workingCopy: { id: "workingCopy", path: "/workingCopy", name: "WorkingCopy" },
          bookmark: "feature",
          selected: revision,
          revisions: [revision],
          bookmarkTip: revision,
          patch: "",
        },
        false,
        "local" as ReviewId,
      );
      storePullRequest(
        storage.db,
        "example/repo/1",
        "remote" as ReviewId,
        ["shared"],
        false,
        "shared",
      );
    })();
  }
});

/** Give each saved thread independent synthetic message identity and anchor evidence. */
function thread(id: string): ReviewThread {
  return {
    id,
    kind: "biff",
    resolved: false,
    humanChangeVersion: 1,
    anchor: {
      path: "file.ts",
      side: "RIGHT",
      line: 1,
      endLine: 1,
      commitId: "head",
      excerpt: "after();",
    },
    messages: [
      { id: `${id}-message`, author: "user", body: "Original", sequence: 1, createdAt: "today" },
    ],
  };
}
