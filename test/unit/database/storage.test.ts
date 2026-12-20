import { reviewIdFor } from "../../support/reviewIds";
import {
  commentReadsByAlias,
  markCommentsRead,
} from "../../../src/server/discussions/commentReads";
import { findOrCreateReview } from "../../../src/server/reviews/reviews";
import {
  editVersion,
  humanChange,
  newMessage,
  readDiscussion,
  updateDiscussion,
} from "../../../src/server/discussions/discussionThreads";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { Storage } from "../../../src/server/database/storage";
import { AgentSessions } from "../../../src/server/agentSessions/agentSessions";
import { WorkingCopies } from "../../../src/server/workingCopies/workingCopies";
import { Inbox } from "../../../src/server/inbox/inbox";
import type { LocalSnapshot } from "../../../src/shared/workingCopies/workingCopies";
import type { ReviewThread } from "../../../src/shared/discussions/discussion";
import { FakeGitHub, idleCheckouts, idleThreadSync } from "../../fakes/FakeGitHub";
import { acceptSnapshot } from "../../../src/server/reviews/reviewSnapshots";

describe("Storage", () => {
  let directory: string;
  let storage: Storage;
  beforeEach(async () => {
    directory = await mkdtemp("/tmp/opencode/biff-storage-");
    storage = new Storage(`${directory}/biff.sqlite`);
  });
  afterEach(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  test("working-copy registrations survive closing and reopening the shared database", async () => {
    // Given a registered canonical working copy
    const workingCopies = new WorkingCopies(storage, async () => directory);
    await workingCopies.add(directory, "Project");

    // When the database connection is reopened
    await reopen();
    const entries = await new WorkingCopies(storage).list();

    // Then the registration remains available
    expect(entries.map((entry) => entry.name)).toEqual(["Project"]);
  });

  test("session acknowledgements survive closing and reopening the database", async () => {
    // Given a session whose agent acknowledged the reader's comment
    const reviews = new AgentSessions(storage);
    const session = await reviews.start(snapshot(directory), "agent-session");
    await updateDiscussion(storage, reviews.openAlias(session.id), (discussion) => {
      const thread: ReviewThread = {
        id: "thread",
        kind: "biff",
        resolved: false,
        humanChangeVersion: 0,
        anchor: {
          path: "file.ts",
          side: "RIGHT",
          line: 1,
          endLine: 1,
          commitId: "head",
          excerpt: "code",
        },
        messages: [newMessage("user", "Feedback", editVersion(discussion))],
      };
      humanChange(discussion, thread);
      discussion.threads.push(thread);
    });
    const delivered = await reviews.acknowledge(session.id, 1);

    // When a fresh daemon reads the session
    await reopen();

    // Then it has the same feedback and acknowledgement
    expect(await new AgentSessions(storage).get(session.id)).toEqual(delivered);
  });

  test("independent read acknowledgements share the database write queue", async () => {
    // Given two tabs using the same database

    // When independent tabs acknowledge messages concurrently
    await Promise.all([
      markCommentsRead(storage, reviewIdFor(storage, "example/repo/1"), ["github:1"]),
      markCommentsRead(storage, reviewIdFor(storage, "example/repo/1"), ["github:2"]),
    ]);

    // Then neither saved read marker is lost
    expect(commentReadsByAlias(storage, "example/repo/1")).toEqual(["github:1", "github:2"]);
  });

  test("an alias write failure rolls back its newly allocated review record", async () => {
    // Given SQLite rejects an alias write
    storage.db.exec(
      "CREATE TRIGGER reject_alias BEFORE INSERT ON review_aliases BEGIN SELECT RAISE(ABORT, 'write rejected'); END",
    );

    // When a review cannot be committed completely
    await findOrCreateReview(storage, "example/repo/1").catch(() => {});

    // Then no orphan review record remains
    expect(storage.db.query("SELECT id FROM reviews").all()).toEqual([]);
  });

  test("failed discussion edits do not poison later saves", async () => {
    // Given an established review
    await findOrCreateReview(storage, "example/repo/1");

    // When one edit fails and a later read marker is saved
    await updateDiscussion(storage, "example/repo/1", () => {
      throw new Error("Edit failed");
    }).catch(() => {});
    await markCommentsRead(storage, reviewIdFor(storage, "example/repo/1"), ["github:3"]);

    // Then the later mutation is durable
    expect(commentReadsByAlias(storage, "example/repo/1")).toEqual(["github:3"]);
  });

  test("personal state survives subsequent restarts", async () => {
    // Given saved inbox state
    storage.db
      .query(
        "INSERT INTO pr_user_state (id, archived_at_ms, restored_until_ms, snooze_until_ms) VALUES (?, ?, ?, ?)",
      )
      .run("example/repo/1", 1799000000000, 0, 1800000000000);

    // When successive startups open the database
    await reopen();
    await reopen();

    // Then the original state is preserved
    expect(storage.db.query("SELECT * FROM pr_user_state").all()).toEqual([
      {
        id: "example/repo/1",
        restored_until_ms: 0,
        snooze_until_ms: 1800000000000,
        new_changes: 0,
        changes_version: 0,
        last_review_id: null,
        archived_at_ms: 1799000000000,
        missed_request: 0,
        missed_follow_ups: 0,
      },
    ]);
  });

  test("repository preference updates survive a restart", async () => {
    // Given an inbox on a fresh database
    const source = new FakeGitHub();
    const inbox = new Inbox(storage, "me", source, idleThreadSync, idleCheckouts);
    inbox.preferences("authored", { repository: "example/old" });

    // When the selected repository changes and the database reopens
    inbox.preferences("authored", { repository: "example/new" });
    await reopen();

    // Then the latest filter is available through the inbox API
    expect(
      new Inbox(storage, "me", source, idleThreadSync, idleCheckouts).preferences("authored"),
    ).toEqual({
      repository: "example/new",
    });
  });

  test("unsaved repository preferences default to all repositories", () => {
    // Given an inbox without saved preferences
    const inbox = new Inbox(storage, "me", new FakeGitHub(), idleThreadSync, idleCheckouts);

    // When the filter is read for the first time
    const preferences = inbox.preferences("requested");

    // Then all repositories are selected
    expect(preferences).toEqual({ repository: "" });
  });

  test("agent sessions survive subsequent restarts", async () => {
    // Given a saved collaboration session
    const session = await new AgentSessions(storage).start(snapshot(directory), "agent-session");

    // When successive startups open the database
    await reopen();
    await reopen();

    // Then the entire session remains readable through the existing API
    expect(await new AgentSessions(storage).get(session.id)).toEqual(session);
    expect(
      storage.db
        .query("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'")
        .all(),
    ).toEqual([]);
  });

  test("populated reviews preserve discussion ownership across restarts", async () => {
    // Given a review with an alias and a durable discussion
    await updateDiscussion(storage, "example/repo/1", (discussion) => {
      discussion.threads.push({
        id: "thread",
        kind: "biff",
        resolved: false,
        humanChangeVersion: 0,
        anchor: {
          path: "file.ts",
          side: "RIGHT",
          line: 1,
          endLine: 1,
          commitId: "head",
          excerpt: "line",
        },
        messages: [
          { id: "message", author: "user", body: "Keep this", createdAt: "today", sequence: 1 },
        ],
      });
    });
    const before = await readDiscussion(storage, "example/repo/1");

    // When successive startups open the database
    await reopen();
    await reopen();

    // Then discussion identity and foreign keys survive without recreating the old table
    expect(await readDiscussion(storage, "example/repo/1")).toEqual(before);
    expect(storage.db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(
      storage.db
        .query("SELECT name FROM sqlite_master WHERE type='table' AND name='review_records'")
        .all(),
    ).toEqual([]);
    expect(
      storage.db
        .query<{ table: string }, []>("PRAGMA foreign_key_list(review_threads)")
        .all()
        .map((key) => key.table),
    ).toEqual(["reviews"]);
  });

  test("reopening the database reclaims the pages that a large delete freed", async () => {
    // Given a saved 4 MB snapshot
    const saved = acceptSnapshot(storage.db, {
      ...snapshot(directory),
      patch: "x".repeat(4_000_000),
    });
    // And its deletion, which leaves its pages free in the file
    storage.db.query("DELETE FROM review_snapshots WHERE id=?").run(saved.snapshotId!);

    // When the daemon reopens the database
    await reopen();

    // Then no free pages remain
    expect(storage.db.query("PRAGMA freelist_count").get()).toEqual({ freelist_count: 0 });
  });

  /** Exercise real connection teardown rather than just constructing a new service. */
  async function reopen() {
    await storage.close();
    storage = new Storage(`${directory}/biff.sqlite`);
  }
});

/** Supply a minimal immutable session snapshot without invoking JJ. */
function snapshot(path: string): LocalSnapshot {
  const revision = {
    commit_id: "a".repeat(40),
    change_id: "change",
    description: "A review",
    author: { name: "Author", email: "author@example.com", timestamp: "2026-10-18T00:00:00Z" },
  };
  return {
    workingCopy: { id: "workingCopy", name: "Project", path },
    selected: revision,
    revisions: [revision],
    patch: "",
  };
}
