import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Storage } from "../../../src/server/database/storage";
import { AgentSessions } from "../../../src/server/agentSessions/agentSessions";
import {
  editVersion,
  humanChange,
  readDiscussion,
  updateDiscussion,
} from "../../../src/server/reviews/reviewThreads";
import { newMessage } from "../../../src/server/reviews/reviewMessages";
import {
  editOrDeleteInDiscussion,
  replyToThread,
} from "../../../src/server/reviews/reviewThreadActions";
import { recordPullRequest, requireReviewSnapshot } from "../../../src/server/reviews/reviews";
import { queryReviewMetadata } from "../../../src/server/stores/reviewStore";
import { findOrCreateLocalReview } from "../../../src/server/reviews/localReviews";
import { readSnapshot } from "../../../src/server/agentSessions/reviewSnapshots";
import { reviewAlias } from "../../../src/shared/reviews/reviewAliases";
import type { LocalSnapshot } from "../../../src/shared/workingCopies/workingCopies";
import type { AgentSession } from "../../../src/shared/agentSessions/agentSessions";
import { newReviewThread } from "../../support/reviewThreads";

describe("agentSessions", () => {
  let storage: Storage;
  let sessions: AgentSessions;
  beforeEach(() => {
    storage = new Storage(":memory:");
    sessions = new AgentSessions(storage);
  });
  afterEach(async () => {
    await storage.close();
  });

  test("a conversation gets a separate session in each working copy, even at the same path", async () => {
    // Given a conversation on a desktop working copy
    const desktop = await sessions.start(snapshot("desktop"), "conversation");

    // When the same conversation identifier starts on a laptop at the same path
    const laptop = await sessions.start(snapshot("laptop"), "conversation");

    // Then the laptop gets its own session
    expect(laptop.id).not.toEqual(desktop.id);
  });

  test("moving a working copy path does not create a new agent conversation", async () => {
    // Given a session on a working copy with a stable identity
    const original = await sessions.start(snapshot("workingCopy"), "conversation");
    // And a new provider location for the same working copy
    const moved = snapshot("workingCopy");
    moved.workingCopy.path = "/moved/project";

    // When the conversation resumes
    const resumed = await sessions.start(moved, "conversation");

    // Then the path is not its identity
    expect(resumed.id).toBe(original.id);
  });

  test("acknowledging feedback does not rewrite the accepted snapshot", async () => {
    // Given a captured review and a database rejecting snapshot writes
    const session = await sessions.start(snapshot("workingCopy"), "conversation");
    storage.db
      .exec(`CREATE TRIGGER immutable_snapshot BEFORE UPDATE ON review_snapshots BEGIN SELECT RAISE(ABORT,'immutable'); END;
      CREATE TRIGGER no_extra_snapshot BEFORE INSERT ON review_snapshots BEGIN SELECT RAISE(ABORT,'unexpected capture'); END;`);

    // When the agent acknowledges its current delivery cursor
    await sessions.acknowledge(session.id, session.humanChangeVersion);

    // Then it still refers to the original capture
    expect((await sessions.get(session.id)).snapshot.snapshotId).toBe(session.snapshot.snapshotId);
  });

  test("a failed capture leaves the accepted snapshot intact", async () => {
    // Given an accepted snapshot
    const session = await sessions.start(snapshot("workingCopy"), "conversation");

    // When the provider disconnects during refresh
    await sessions
      .refresh(session.id, async () => {
        throw new Error("Provider offline");
      })
      .catch(() => {});

    // Then the previous immutable capture remains selected
    expect((await sessions.get(session.id)).snapshot).toEqual(session.snapshot);
  });

  test("refresh retains the previous immutable capture", async () => {
    // Given a session referencing a captured patch
    const session = await sessions.start(snapshot("workingCopy"), "conversation");

    // When a new snapshot is accepted
    await sessions.refresh(session.id, async () => ({
      ...snapshot("workingCopy"),
      patch: "new patch",
    }));

    // Then the original snapshot is independently readable
    expect(readSnapshot(storage.db, session.snapshot.snapshotId!)).toEqual(session.snapshot);
  });

  test("agents share canonical messages but acknowledge feedback independently", async () => {
    // Given two agents attached to the same bookmark review
    const captured = snapshot("workingCopy");
    captured.identity = await findOrCreateLocalReview(storage, captured);
    const first = await sessions.start(captured, "first");
    const second = await sessions.start(captured, "second");
    // And a comment from the reader in that review
    await comment(first, "Feedback");

    // When only the first agent acknowledges it
    await sessions.acknowledge(first.id, (await sessions.get(first.id)).humanChangeVersion);

    // Then the other agent still has that one canonical message as pending feedback
    expect(await sessions.get(second.id)).toMatchObject({
      acknowledged: 0,
      humanChangeVersion: 1,
      threads: [{ messages: [{ id: "message", body: "Feedback" }] }],
    });
  });

  test("a session on a single commit shares a review the browser can name by its alias", async () => {
    // Given a session on a snapshot without a bookmark review
    const session = await sessions.start(snapshot("workingCopy"), "conversation");

    // When the browser reads the discussion of the alias it builds from the session
    const discussion = await readDiscussion(
      storage,
      reviewAlias({ workingCopy: "workingCopy", id: session.reviewId }),
    );

    // Then it is the session's own review
    expect(discussion.identity?.id).toBe(session.reviewId);
  });

  test("an agent reply does not wake the agent", async () => {
    // Given an agent that acknowledged the reader's comment
    const session = await sessions.start(snapshot("workingCopy"), "conversation");
    await comment(session, "Feedback");
    const delivered = await sessions.get(session.id);
    await sessions.acknowledge(session.id, delivered.humanChangeVersion);

    // When the agent replies
    await replyToThread(
      storage,
      sessions.openAlias(session.id),
      "thread",
      "Done",
      undefined,
      "agent",
    );

    // Then it has no new feedback
    expect((await sessions.get(session.id)).humanChangeVersion).toBe(delivered.humanChangeVersion);
  });

  test("deleting the reader's last message wakes the agent although the thread is gone", async () => {
    // Given an agent that acknowledged the reader's comment
    const session = await sessions.start(snapshot("workingCopy"), "conversation");
    await comment(session, "Feedback");
    const delivered = await sessions.get(session.id);
    await sessions.acknowledge(session.id, delivered.humanChangeVersion);

    // When the reader deletes the comment, and with it the thread
    await updateDiscussion(storage, sessions.openAlias(session.id), (discussion) => {
      editOrDeleteInDiscussion(discussion, discussion.threads[0], "message");
    });

    // Then the deletion is new feedback
    expect((await sessions.get(session.id)).humanChangeVersion).toBeGreaterThan(
      delivered.humanChangeVersion,
    );
  });

  test("finished sessions retain their historical discussion", async () => {
    // Given a finished conversation with feedback
    const session = await sessions.start(snapshot("workingCopy"), "conversation");
    await comment(session, "Original");
    const finished = await sessions.finish(session.id);

    // When the review's discussion changes later
    await updateDiscussion(
      storage,
      reviewAlias({ workingCopy: "workingCopy", id: session.reviewId }),
      (discussion) => {
        discussion.threads[0].messages[0].body = "Later edit";
        humanChange(discussion, discussion.threads[0]);
      },
    );

    // Then reopening the ended conversation retains its frozen view
    expect(await sessions.get(session.id)).toMatchObject({
      humanChangeVersion: finished.humanChangeVersion,
      threads: finished.threads,
    });
  });

  test("a PR session keeps its discussion when another checkout links during refresh", async () => {
    // Given an agent reviewing the PR with unpushed edits in a second checkout
    const head = snapshot("desktop");
    const alias = "example/project/1";
    const commit = head.selected.commit_id;
    const pr = await recordPullRequest(storage, alias, [commit], false, commit);
    const edits = snapshot("laptop");
    edits.bookmark = "feature";
    edits.selected.commit_id = "b".repeat(40);
    edits.identity = await findOrCreateLocalReview(storage, edits);
    const session = await sessions.start(edits, "conversation", alias);
    const originalAlias = sessions.openAlias(session.id);
    await comment(session, "Feedback");
    // When Biff links the desktop review while the laptop captures its edits
    const refreshed = await sessions.refresh(session.id, async () => {
      await findOrCreateLocalReview(storage, head);
      edits.selected.commit_id = "c".repeat(40);
      return edits;
    });
    // Then the laptop keeps the PR's feedback and records the new commit on the linked review
    expect(refreshed.reviewId).not.toBe(pr.id);
    expect(refreshed).toMatchObject({
      pr: alias,
      threads: [{ messages: [{ body: "Feedback" }] }],
    });
    expect(queryReviewMetadata(storage.db, refreshed.reviewId).commits).toEqual([
      commit,
      session.snapshot.selected.commit_id,
      edits.selected.commit_id,
    ]);
    await requireReviewSnapshot(storage, originalAlias, edits.selected.commit_id);
  });

  test("a refresh onto another review starts its acknowledgement again", async () => {
    // Given an agent that acknowledged feedback in its first review
    const session = await sessions.start(snapshot("workingCopy"), "conversation");
    await comment(session, "Feedback");
    await sessions.acknowledge(session.id, (await sessions.get(session.id)).humanChangeVersion);

    // When a refresh captures a snapshot of a different review
    const captured = snapshot("workingCopy");
    captured.identity = await findOrCreateLocalReview(storage, captured);
    const refreshed = await sessions.refresh(session.id, async () => captured);

    // Then the agent has acknowledged none of the new review's feedback
    expect(refreshed.acknowledged).toBe(0);
  });

  test("starting a session deletes a day-old snapshot that no session references", async () => {
    // Given a session whose refresh replaced its first snapshot
    const session = await sessions.start(snapshot("workingCopy"), "conversation");
    await sessions.refresh(session.id, async () => ({
      ...snapshot("workingCopy"),
      patch: "new patch",
    }));
    // And the first snapshot was captured two days ago
    backdateSnapshot(session.snapshot.snapshotId!);

    // When another agent starts a session
    await sessions.start(snapshot("workingCopy"), "another conversation");

    // Then the first snapshot is gone
    expect(() => readSnapshot(storage.db, session.snapshot.snapshotId!)).toThrow(
      "Review snapshot not found",
    );
  });

  test("starting a session keeps a day-old snapshot that a session references", async () => {
    // Given a session whose snapshot was captured two days ago
    const session = await sessions.start(snapshot("workingCopy"), "conversation");
    backdateSnapshot(session.snapshot.snapshotId!);

    // When another agent starts a session
    await sessions.start(snapshot("workingCopy"), "another conversation");

    // Then the first session's snapshot is still readable
    expect(readSnapshot(storage.db, session.snapshot.snapshotId!)).toEqual(session.snapshot);
  });

  /** Move a snapshot's capture time two days back, past the one-day grace for unreferenced snapshots. */
  function backdateSnapshot(id: string): void {
    storage.db
      .query("UPDATE review_snapshots SET captured_at=? WHERE id=?")
      .run(new Date(Date.now() - 2 * 86400_000).toISOString(), id);
  }

  /** Save the reader's comment in the session's review, as the browser would. */
  async function comment(session: AgentSession, body: string): Promise<void> {
    await updateDiscussion(
      storage,
      reviewAlias({ workingCopy: session.snapshot.workingCopy.id, id: session.reviewId }),
      (discussion) => {
        const posted = newReviewThread({
          commitId: session.snapshot.selected.commit_id,
          excerpt: "code",
          messages: [{ ...newMessage("user", body, editVersion(discussion)), id: "message" }],
        });
        humanChange(discussion, posted);
        discussion.threads.push(posted);
      },
    );
  }
});

/** Two providers may use the same filesystem path; the central ID distinguishes them. */
function snapshot(workingCopy: string): LocalSnapshot {
  const selected = {
    commit_id: "a".repeat(40),
    change_id: "change",
    description: "Review",
    author: { name: "Author", email: "author@example.com", timestamp: "2026-10-26T00:00:00Z" },
  };
  return {
    workingCopy: { id: workingCopy, name: "Project", path: "/home/stephen/project" },
    selected,
    revisions: [selected],
    patch: "captured patch",
  };
}
