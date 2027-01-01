import { reviewIdFor } from "../../support/reviewIds";
import {
  followUps,
  followUpHunk,
  followUpThread,
  reconcileFollowUpThreads,
} from "../../../src/server/progress/followUps";
import {
  hunkApprovals,
  needsFollowUpDiff,
  parsePatchHunks,
  recordLatestHunks,
} from "../../../src/server/progress/logicalHunks";
import { beginHunkGeneration } from "../../../src/server/progress/hunkGenerations";
import { findOrCreateLocalReview } from "../../../src/server/reviews/localReviews";
import { findOrCreateReview, recordPullRequest } from "../../../src/server/reviews/reviews";
import { updateDiscussion } from "../../../src/server/discussions/discussionThreads";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Storage } from "../../../src/server/database/storage";
import { identifyHunks, type HunkIdentity } from "../../../src/shared/diffs/hunkIdentity";
import { parsePatch } from "../../../src/client/viewer/patches";
import type { LocalSnapshot } from "../../../src/shared/workingCopies/workingCopies";
import type { ReviewThread } from "../../../src/shared/discussions/discussion";
import { createCaller } from "../../../src/server/trpc/router";
import { stopServices } from "../../../src/server/daemon/services";
import { testServices } from "../../support/testServices";

const patch =
  "diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-before();\n+after();\n";

describe("followUps", () => {
  test("the API durably flags and completes a hunk together", async () => {
    // Given a PR hunk and the real persistence API
    const storage = new Storage(":memory:");
    const services = testServices(storage);
    try {
      const caller = createCaller(services);
      const [hunk] = await identifyHunks(parsePatch(patch));
      // When the user flags the hunk
      await caller.review.setFollowUp({
        review: { repo: "example/project", number: 12 },
        enabled: true,
        target: { type: "hunk", identity: hunk, head: "a".repeat(40) },
      });
      // Then both personal state and reviewed progress are durable
      expect(followUps(storage, reviewIdFor(storage, "example/project/12"), "pr")).toMatchObject([
        { type: "hunk", hash: hunk.hash },
      ]);
      expect(
        await hunkApprovals(storage, reviewIdFor(storage, "example/project/12")),
      ).toMatchObject([{ hash: hunk.hash, head: "a".repeat(40) }]);
    } finally {
      await stopServices(services);
    }
  });

  test("clearing a follow-up preserves hunk completion", async () => {
    // Given a flagged and reviewed hunk
    const storage = new Storage(":memory:");
    try {
      const [hunk] = await identifyHunks(parsePatch(patch));
      await followUpHunk(
        storage,
        reviewIdFor(storage, "example/project/12"),
        "pr",
        hunk,
        "head",
        true,
      );
      // When the flag is cleared
      await followUpHunk(
        storage,
        reviewIdFor(storage, "example/project/12"),
        "pr",
        hunk,
        "head",
        false,
      );
      // Then completion remains but the follow-up is gone
      expect(followUps(storage, reviewIdFor(storage, "example/project/12"), "pr")).toEqual([]);
      expect(
        await hunkApprovals(storage, reviewIdFor(storage, "example/project/12")),
      ).toMatchObject([{ hash: hunk.hash }]);
    } finally {
      await storage.close();
    }
  });

  test("reconciliation retains moved exact edits", async () => {
    // Given a flagged hunk
    const storage = new Storage(":memory:");
    try {
      const [hunk] = await identifyHunks(parsePatch(patch));
      await followUpHunk(
        storage,
        reviewIdFor(storage, "example/project/12"),
        "pr",
        hunk,
        "old",
        true,
      );
      // When unrelated edits shift its coordinates
      await recordPatch(
        storage,
        "example/project/12",
        patch.replace("-1 +1", "-20 +20"),
        "new",
        "pr",
      );
      // Then the flag follows its exact content
      expect(followUps(storage, reviewIdFor(storage, "example/project/12"), "pr")).toMatchObject([
        { hash: hunk.hash },
      ]);
    } finally {
      await storage.close();
    }
  });

  test("a complete new diff drops a changed hunk", async () => {
    // Given a flagged hunk
    const storage = new Storage(":memory:");
    try {
      const [hunk] = await identifyHunks(parsePatch(patch));
      await followUpHunk(
        storage,
        reviewIdFor(storage, "example/project/12"),
        "pr",
        hunk,
        "old",
        true,
      );
      // When the new complete diff replaces the edit
      await recordPatch(
        storage,
        "example/project/12",
        patch.replace("after();", "different();"),
        "new",
        "pr",
      );
      // Then the obsolete flag is gone
      expect(followUps(storage, reviewIdFor(storage, "example/project/12"), "pr")).toEqual([]);
    } finally {
      await storage.close();
    }
  });

  test("a remote diff preserves unpublished local hunks", async () => {
    // Given a local flag sharing a review
    const storage = new Storage(":memory:");
    try {
      const identity = await findOrCreateReview(storage, "example/project/12");
      storage.db
        .query("INSERT INTO review_aliases VALUES (?, ?)")
        .run("jj/workingCopy/local", identity.id);
      const [hunk] = await identifyHunks(parsePatch(patch));
      await followUpHunk(
        storage,
        reviewIdFor(storage, "jj/workingCopy/local"),
        "local",
        hunk,
        "unpublished",
        true,
      );
      // When the older remote diff is reconciled
      await recordPatch(storage, "example/project/12", "", "remote", "pr");
      // Then unpublished work stays flagged
      expect(
        followUps(storage, reviewIdFor(storage, "jj/workingCopy/local"), "local"),
      ).toMatchObject([{ hash: hunk.hash, source: "local" }]);
      expect(followUps(storage, reviewIdFor(storage, "example/project/12"), "pr")).toEqual([]);
    } finally {
      await storage.close();
    }
  });

  test("deleted GitHub threads lose their personal flags", async () => {
    // Given two flagged threads
    const storage = new Storage(":memory:");
    try {
      const location = { path: "file.ts", line: 1, side: "RIGHT" as const };
      await followUpThread(
        storage,
        reviewIdFor(storage, "example/project/12"),
        "pr",
        { type: "thread", id: "github:1", location, label: "first" },
        true,
      );
      await followUpThread(
        storage,
        reviewIdFor(storage, "example/project/12"),
        "pr",
        { type: "thread", id: "github:2", location, label: "second" },
        true,
      );
      // When a complete conversation contains only the second thread
      await reconcileFollowUpThreads(
        storage,
        reviewIdFor(storage, "example/project/12"),
        [2],
        Date.now(),
      );
      // Then only the surviving thread stays flagged
      expect(followUps(storage, reviewIdFor(storage, "example/project/12"), "pr")).toMatchObject([
        { id: "github:2" },
      ]);
    } finally {
      await storage.close();
    }
  });

  test("a flag added during a diff fetch survives its older snapshot", async () => {
    // Given the candidates captured before a remote fetch
    const storage = new Storage(":memory:");
    try {
      const [hunk] = await identifyHunks(parsePatch(patch));
      await followUpHunk(
        storage,
        reviewIdFor(storage, "example/project/12"),
        "pr",
        hunk,
        "old",
        true,
      );
      const token = beginHunkGeneration(storage, reviewIdFor(storage, "example/project/12"), "pr");
      // And a reader flags a newer version while that fetch is pending
      await followUpHunk(
        storage,
        reviewIdFor(storage, "example/project/12"),
        "pr",
        hunk,
        "newer",
        true,
      );
      // When the older complete diff arrives
      await recordPatch(storage, "example/project/12", "", "old", "pr", token);
      // Then the newer flag is retained
      expect(followUps(storage, reviewIdFor(storage, "example/project/12"), "pr")).toMatchObject([
        { hash: hunk.hash },
      ]);
    } finally {
      await storage.close();
    }
  });
});

describe("relational followUps", () => {
  let storage: Storage;
  let hunk: HunkIdentity;
  const pr = "example/project/12";
  const local = "jj/workingCopy/local";

  beforeEach(async () => {
    storage = new Storage(":memory:");
    const [change] = await identifyHunks(parsePatch(patch));
    hunk = {
      path: change.path,
      hash: change.hash,
      oldLine: change.oldLine,
      newLine: change.newLine,
      duplicate: change.duplicate,
    };
    const identity = await findOrCreateReview(storage, pr);
    storage.db.query("INSERT INTO review_aliases VALUES (?,?)").run(local, identity.id);
  });
  afterEach(async () => {
    await storage.close();
  });

  test("JJ rewrites update presence without replacing the commented logical hunk", async () => {
    // Given a flagged hunk shared with a comment anchor
    await updateDiscussion(storage, local, (discussion) => {
      discussion.threads.push(thread("thread", hunk));
    });
    await followUpHunk(storage, reviewIdFor(storage, local), "local", hunk, "old-sha", true);
    const before = storage.db.query<{ id: string }, []>("SELECT id FROM logical_hunks").get()!;

    // When JJ rewrites the commit and the edit moves to a later line
    await recordPatch(storage, local, patch.replace("-1 +1", "-20 +20"), "rewritten-sha", "local");

    // Then the original identity and flag remain attached to the current local head
    expect(
      storage.db.query("SELECT id,follow_up,local_head,pr_head FROM logical_hunks").all(),
    ).toEqual([{ id: before.id, follow_up: 1, local_head: "rewritten-sha", pr_head: null }]);
    expect(storage.db.query("SELECT hunk_id FROM thread_anchors").all()).toEqual([
      { hunk_id: before.id },
    ]);
  });

  test("PR disappearance hides a flag there while preserving its local presence", async () => {
    // Given one flagged edit observed in both sources
    await followUpHunk(storage, reviewIdFor(storage, local), "local", hunk, "local-head", true);
    await recordPatch(storage, pr, patch, "pr-head", "pr");

    // When only the PR loses the edit
    await recordPatch(storage, pr, "", "next-pr-head", "pr");

    // Then PR counts and lists exclude it while local review can still act on it
    expect(followUps(storage, reviewIdFor(storage, pr), "pr")).toEqual([]);
    expect(followUps(storage, reviewIdFor(storage, local), "local")).toEqual([
      { ...hunk, type: "hunk", head: "local-head", source: "local" },
    ]);
  });

  test("disappearance from both sources clears the flag without deleting the entity", async () => {
    // Given a flagged edit present locally and on the PR
    await followUpHunk(storage, reviewIdFor(storage, local), "local", hunk, "local-head", true);
    await recordPatch(storage, pr, patch, "pr-head", "pr");
    // And the local edit has disappeared
    await recordPatch(storage, local, "", "next-local", "local");

    // When the PR also loses it
    await recordPatch(storage, pr, "", "next-pr", "pr");

    // Then the hunk survives with neither presence nor a follow-up flag
    expect(
      storage.db.query("SELECT follow_up,local_head,pr_head FROM logical_hunks").all(),
    ).toEqual([{ follow_up: 0, local_head: null, pr_head: null }]);
    expect(
      storage.db.query("SELECT local_reconciled_head,pr_reconciled_head FROM reviews").all(),
    ).toEqual([{ local_reconciled_head: "next-local", pr_reconciled_head: "next-pr" }]);
  });

  test("an automatically cleared flag does not return when its hunk reappears", async () => {
    // Given an edit whose last presence disappeared
    await followUpHunk(storage, reviewIdFor(storage, pr), "pr", hunk, "old", true);
    await recordPatch(storage, pr, "", "gone", "pr");

    // When its exact content returns in another commit
    await recordPatch(storage, pr, patch, "returned", "pr");

    // Then presence returns but the cleared user flag does not
    expect(storage.db.query("SELECT follow_up,pr_head FROM logical_hunks").all()).toEqual([
      { follow_up: 0, pr_head: "returned" },
    ]);
  });

  test("a held older fetch cannot undo a newer completed comparison", async () => {
    // Given two independent source fetches started in order
    await followUpHunk(storage, reviewIdFor(storage, pr), "pr", hunk, "initial", true);
    const older = beginHunkGeneration(storage, reviewIdFor(storage, pr), "pr");
    const newer = beginHunkGeneration(storage, reviewIdFor(storage, pr), "pr");
    const held = Promise.withResolvers<void>();
    const pending = held.promise.then(() => recordPatch(storage, pr, "", "older", "pr", older));
    // And the newer comparison finishes first
    await recordPatch(storage, pr, patch, "newer", "pr", newer);

    // When the old empty response finally arrives
    held.resolve();
    await pending;

    // Then it cannot clear the newer observation or flag
    expect(followUps(storage, reviewIdFor(storage, pr), "pr")).toMatchObject([{ head: "newer" }]);
    expect(needsFollowUpDiff(storage, reviewIdFor(storage, pr), "newer")).toEqual(false);
  });

  test("same-head flag reversals invalidate a pending empty snapshot", async () => {
    // Given a pending fetch at the same head as the original flag
    await followUpHunk(storage, reviewIdFor(storage, pr), "pr", hunk, "head", true);
    const pending = beginHunkGeneration(storage, reviewIdFor(storage, pr), "pr");
    // And the user clears then restores that flag before it completes
    await followUpHunk(storage, reviewIdFor(storage, pr), "pr", hunk, "head", false);
    await followUpHunk(storage, reviewIdFor(storage, pr), "pr", hunk, "head", true);

    // When the older response arrives
    await recordPatch(storage, pr, "", "head", "pr", pending);

    // Then the latest intent survives and a fresh comparison is still required
    expect(followUps(storage, reviewIdFor(storage, pr), "pr")).toMatchObject([{ head: "head" }]);
    expect(needsFollowUpDiff(storage, reviewIdFor(storage, pr), "head")).toEqual(true);
  });

  test("duplicate edits do not borrow each other's presence", async () => {
    // Given two identical edits distinguished by their coordinates
    const first = { ...hunk, duplicate: true };
    const second = { ...first, oldLine: 20, newLine: 20 };
    await followUpHunk(storage, reviewIdFor(storage, pr), "pr", first, "old", true);
    await followUpHunk(storage, reviewIdFor(storage, pr), "pr", second, "old", true);

    // When the current comparison retains only the second duplicate
    await recordLatestHunks(
      storage,
      reviewIdFor(storage, pr),
      [second],
      "new",
      "pr",
      beginHunkGeneration(storage, reviewIdFor(storage, pr), "pr"),
    );

    // Then only that exact duplicate remains flagged
    expect(followUps(storage, reviewIdFor(storage, pr), "pr")).toEqual([
      { ...second, type: "hunk", source: "pr", head: "new" },
    ]);
  });

  test("linking reviews merges presence and redirects comment anchors", async () => {
    // Given separate local and PR identities with comments on the same edit
    const localIdentity = await findOrCreateLocalReview(storage, snapshot());
    const localScope = `jj/workingCopy/${localIdentity.id}`;
    await updateDiscussion(storage, localScope, (discussion) => {
      discussion.threads.push(thread("biff-thread", hunk));
    });
    await followUpHunk(
      storage,
      reviewIdFor(storage, localScope),
      "local",
      hunk,
      "local-head",
      true,
    );
    const target = storage.db
      .query<{ id: string }, [string]>("SELECT id FROM logical_hunks WHERE review_id=?")
      .get(localIdentity.id)!;
    await updateDiscussion(storage, pr, (discussion) => {
      discussion.threads.push(thread("pr-thread", hunk));
    });
    await followUpHunk(storage, reviewIdFor(storage, pr), "pr", hunk, "shared", true);

    // When the PR head links it to the local bookmark
    await recordPullRequest(storage, pr, ["shared"], false, "shared");

    // Then both anchors reference the surviving identity with both observations intact
    expect(
      storage.db.query("SELECT id,review_id,follow_up,local_head,pr_head FROM logical_hunks").all(),
    ).toEqual([
      {
        id: target.id,
        review_id: localIdentity.id,
        follow_up: 1,
        local_head: "local-head",
        pr_head: "shared",
      },
    ]);
    expect(storage.db.query("SELECT hunk_id FROM thread_anchors ORDER BY id").all()).toEqual([
      { hunk_id: target.id },
      { hunk_id: target.id },
    ]);
    expect(await hunkApprovals(storage, reviewIdFor(storage, pr))).toMatchObject([
      { hash: hunk.hash, head: "local-head" },
    ]);
    expect(storage.db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  test("thread follow-up labels are derived from the current canonical message", async () => {
    // Given a flagged local conversation
    await updateDiscussion(storage, local, (discussion) => {
      discussion.threads.push(thread("thread", hunk));
    });
    await followUpThread(
      storage,
      reviewIdFor(storage, local),
      "local",
      {
        type: "thread",
        id: "local:thread",
        label: "Stale label",
        location: { path: "file.ts", side: "RIGHT", line: 1 },
      },
      true,
    );

    // When the message text changes
    await updateDiscussion(storage, local, (discussion) => {
      discussion.threads[0].messages[0].body = "Updated question";
    });

    // Then the follow-up label uses that message instead of a separate JSON copy
    expect(followUps(storage, reviewIdFor(storage, local), "local")).toMatchObject([
      { type: "thread", id: "local:thread", label: "Updated question" },
    ]);
  });

  test("a published review comment's follow-up keeps its GitHub ID", async () => {
    // Given a review comment that GitHub published as comment 42
    await updateDiscussion(storage, pr, (discussion) => {
      const comment: ReviewThread = { ...thread("comment", hunk), kind: "pendingReview" };
      comment.messages[0].published = {
        pr,
        id: 42,
        url: "https://github.com/comment/42",
        publishedAt: "today",
      };
      discussion.threads.push(comment);
    });

    // When the reader flags that GitHub thread on the PR page
    await followUpThread(
      storage,
      reviewIdFor(storage, pr),
      "pr",
      {
        type: "thread",
        id: "github:42",
        label: "Question",
        location: { path: "file.ts", side: "RIGHT", line: 1 },
      },
      true,
    );

    // Then the PR page finds the flag under the ID it set
    expect(followUps(storage, reviewIdFor(storage, pr), "pr")).toMatchObject([
      { type: "thread", id: "github:42" },
    ]);
  });

  test("flagging from a stale view doesn't list a hunk the latest comparison dropped", async () => {
    // Given Biff saw the PR at an older head with the hunk
    await recordPullRequest(storage, pr, ["older"], false, "older");
    await recordPatch(storage, pr, patch, "older", "pr");
    // And then at a newer head whose comparison no longer has it
    await recordPullRequest(storage, pr, ["newer"], false, "newer");
    await recordPatch(storage, pr, "", "newer", "pr");

    // When the reader flags the hunk from a page still showing the older head
    await followUpHunk(storage, reviewIdFor(storage, pr), "pr", hunk, "older", true);

    // Then the PR doesn't list the flag
    expect(followUps(storage, reviewIdFor(storage, pr), "pr")).toEqual([]);
  });
});

/** Supply an anchored discussion that shares the flagged edit's identity. */
function thread(id: string, hunk: HunkIdentity): ReviewThread {
  return {
    id,
    kind: "biff",
    resolved: false,
    humanChangeVersion: 0,
    anchor: {
      path: hunk.path,
      side: "RIGHT",
      line: hunk.newLine,
      endLine: hunk.newLine,
      commitId: "head",
      excerpt: "after();",
    },
    hunk: { hunk, offset: 0, text: "after();" },
    messages: [
      { id: `${id}-message`, body: "Question", author: "user", createdAt: "today", sequence: 1 },
    ],
  };
}

/** A local bookmark matches the PR through its published tip while local edits are ahead. */
function snapshot(): LocalSnapshot {
  const revision = {
    commit_id: "shared",
    change_id: "change",
    description: "Review",
    author: { name: "Author", email: "author@example.com", timestamp: "today" },
  };
  return {
    workingCopy: { id: "workingCopy", path: "/workingCopy", name: "WorkingCopy" },
    bookmark: "feature",
    selected: revision,
    revisions: [revision],
    bookmarkTip: revision,
    patch,
  };
}

/** Record a patch's hunks the way the inbox and local reviews do, capturing the token before parsing. */
async function recordPatch(
  storage: Storage,
  scope: string,
  patch: string,
  head: string,
  source: "pr" | "local",
  token = beginHunkGeneration(storage, reviewIdFor(storage, scope), source),
) {
  await recordLatestHunks(
    storage,
    reviewIdFor(storage, scope),
    await parsePatchHunks(patch, head),
    head,
    source,
    token,
  );
}
