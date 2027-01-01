import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { hunkHashInput } from "../../shared/diffs/hunkIdentity";
import { hunkBreaks } from "../../shared/diffs/semanticChanges";
import { hunkLineCounts } from "../../shared/diffs/hunkText";

interface Migration {
  version: number;
  apply: (db: Database) => void;
}

/**
 * Every upgrade after the version-19 baseline that schema.ts creates on fresh databases.
 *
 * Tests can migrate a database part way, such as `migrate(db, schemaMigrations.filter((m) => m.version < 44))`.
 */
export const schemaMigrations: Migration[] = [
  { version: 20, apply: workspaceSnapshots },
  { version: 21, apply: reviewChangeIds },
  { version: 22, apply: reviewChanges },
  { version: 23, apply: viewedSyncErrors },
  { version: 24, apply: prCommentResolutions },
  { version: 25, apply: sinceReview },
  { version: 26, apply: hunkHistory },
  { version: 27, apply: cachedPullRequests },
  { version: 28, apply: waitingOnAuthor },
  { version: 29, apply: seenHunks },
  { version: 30, apply: symbolIndexes },
  { version: 31, apply: indentationInsensitiveHunks },
  { version: 32, apply: activeTime },
  { version: 33, apply: timestampUnits },
  { version: 34, apply: unreviewedHunks },
  { version: 35, apply: columnNames },
  { version: 36, apply: reviewWideSequences },
  { version: 37, apply: unforkedThreads },
  { version: 38, apply: unpendingMessages },
  { version: 39, apply: pushOnlyViewed },
  { version: 40, apply: exactCommitLinks },
  { version: 41, apply: threadAttachmentHeads },
  { version: 42, apply: hunkAnchors },
  { version: 43, apply: biffChangeStamps },
  { version: 44, apply: reviewRequestTimes },
  { version: 45, apply: derivedApprovers },
  { version: 46, apply: separatePrReads },
  { version: 47, apply: derivedWaiting },
  { version: 48, apply: knownMessageText },
  { version: 49, apply: stateUndo },
  { version: 50, apply: threadKinds },
  { version: 51, apply: pendingReviews },
  { version: 52, apply: workingCopies },
  { version: 53, apply: humanChangeVersions },
  { version: 54, apply: unreferencedSnapshots },
  { version: 55, apply: gitWorkingTrees },
  { version: 56, apply: pullRequestOverviews },
  { version: 57, apply: oneReader },
  { version: 58, apply: pullRequestLifecycle },
  { version: 59, apply: missedReviews },
  { version: 60, apply: (db) => splitSavedHunks(db, "replacements") },
  { version: 61, apply: (db) => splitSavedHunks(db, "long paragraphs") },
  // Databases already at 61 still have whole JSDocs. Reapplying the splitter preserves existing stops.
  { version: 62, apply: (db) => splitSavedHunks(db, "long paragraphs") },
  // The preview applied 62 with size limits, so split its remaining JSDoc paragraphs too.
  { version: 63, apply: (db) => splitSavedHunks(db, "jsdoc") },
  { version: 64, apply: insights },
  // Older reviews can still group the last JSDoc paragraph with its declaration.
  { version: 65, apply: (db) => splitSavedHunks(db, "jsdoc") },
  // The unchanged lines around each hunk of a PR's current diff; see `updatePrDiffText`. They start
  // out NULL, so the next sync of each open PR fills them in.
  {
    version: 66,
    apply: (db) =>
      db.exec(`ALTER TABLE logical_hunks ADD COLUMN pr_context_before TEXT;
        ALTER TABLE logical_hunks ADD COLUMN pr_context_after TEXT;`),
  },
];

/** Extend the thread kind constraint without replacing the table that owns all comment anchors. */
function insights(db: Database): void {
  db.exec(`ALTER TABLE review_threads RENAME COLUMN kind TO old_kind;
    ALTER TABLE review_threads ADD COLUMN kind TEXT NOT NULL DEFAULT 'biff'
      CHECK(kind IN ('biff','pendingReview','github','insight'));
    UPDATE review_threads SET kind=old_kind;
    ALTER TABLE review_threads DROP COLUMN old_kind;
    ALTER TABLE review_threads ADD COLUMN insight_kind TEXT
      CHECK((kind='insight') = (insight_kind IS NOT NULL))
      CHECK(insight_kind IN ('question','tldr','issue'));

    CREATE TABLE agent_runs (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES review_threads(id) ON DELETE CASCADE,
      question_id TEXT NOT NULL REFERENCES review_messages(id) ON DELETE CASCADE,
      answer_id TEXT REFERENCES review_messages(id) ON DELETE SET NULL,
      status TEXT NOT NULL CHECK(status IN ('queued','preparing','running','completed','failed','cancelled','interrupted')),
      error TEXT, created_at_ms INTEGER NOT NULL, finished_at_ms INTEGER
    );
    CREATE INDEX agent_runs_thread ON agent_runs(thread_id);`);
}

/** Apply future upgrades after schema.ts creates the version-19 baseline on fresh databases. */
export function migrate(db: Database, migrations: Migration[] = schemaMigrations): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY);
    INSERT OR IGNORE INTO schema_migrations (version) VALUES (19);`);
  for (const migration of migrations)
    db.transaction(() => {
      if (db.query("SELECT version FROM schema_migrations WHERE version=?").get(migration.version))
        return;
      migration.apply(db);
      db.query("INSERT INTO schema_migrations (version) VALUES (?)").run(migration.version);
    })();
}

/**
 * Stamp human discussion changes with one review-wide counter instead of per-session copies.
 *
 * Agent sessions used to copy their review's threads into `agent_session_threads` and
 * `agent_session_messages` and number them per session. Now they read the review's discussion, and
 * `reviews.human_sequence` holds the discussion version of the reader's last change.
 *
 * - Old stamps are small per-thread or per-session counts. Raising `discussion_version` above all of
 *   them keeps new stamps, which are the next version, after every existing message.
 * - An open session that had delivered everything acknowledges the new counter. One with
 *   unacknowledged feedback acknowledges 0, so its agent receives the whole discussion again rather
 *   than losing that feedback.
 * - A finished session keeps its frozen threads, numbered as before, with `human_sequence` renamed to
 *   say it only matters once the session finished.
 * - A session on a single commit had a review named `collaboration/<session>`. It also gets the
 *   ordinary local alias `jj/<workspace>/<review>`, which agent commands and the browser now use.
 */
function reviewWideSequences(db: Database): void {
  db.exec(`DROP TABLE agent_session_messages;
    DROP TABLE agent_session_threads;
    ALTER TABLE reviews ADD COLUMN human_sequence INTEGER NOT NULL DEFAULT 0;
    UPDATE reviews SET discussion_version=max(discussion_version,
      COALESCE((SELECT max(human_sequence) FROM review_threads WHERE review_id=reviews.id),0),
      COALESCE((SELECT max(m.sequence) FROM review_messages m JOIN review_threads t ON t.id=m.thread_id
        WHERE t.review_id=reviews.id),0));
    UPDATE reviews SET human_sequence=discussion_version;
    UPDATE agent_sessions SET acknowledged=CASE WHEN human_sequence>acknowledged THEN 0
      ELSE (SELECT human_sequence FROM reviews WHERE id=agent_sessions.review_id) END WHERE finished=0;
    ALTER TABLE agent_sessions DROP COLUMN sequence;
    ALTER TABLE agent_sessions RENAME COLUMN human_sequence TO finished_human_sequence;
    INSERT OR IGNORE INTO review_aliases (alias,review_id)
      SELECT 'jj/'||workspace_id||'/'||review_id,review_id FROM agent_sessions;`);
}

/**
 * Record when the reader unreviewed a hunk, so importing GitHub's Viewed flags cannot re-approve it.
 *
 * Existing rows start without a record, so imports treat them exactly as they did before this column existed.
 */
function unreviewedHunks(db: Database): void {
  db.exec("ALTER TABLE logical_hunks ADD COLUMN unreviewed_at_ms INTEGER;");
}

/**
 * Name every integer timestamp column with its unit; all of them already hold epoch milliseconds.
 *
 * Integer and text timestamps both used a bare `_at`, so readers could not tell epoch numbers from ISO
 * strings. Renaming keeps every value and lets SQLite rewrite dependent indexes and constraints.
 */
function timestampUnits(db: Database): void {
  const columns: Array<[table: string, from: string, to: string]> = [
    ["inbox_queues", "updated_at", "updated_at_ms"],
    ["inbox_tracked_prs", "archived_at", "archived_at_ms"],
    ["inbox_tracked_prs", "checked_at", "checked_at_ms"],
    ["inbox_tracked_prs", "closed_at", "closed_at_ms"],
    ["pr_user_state", "restored_until", "restored_until_ms"],
    ["pr_user_state", "snooze_until", "snooze_until_ms"],
    ["prs", "metadata_refreshed_at", "metadata_refreshed_at_ms"],
    ["prs", "status_refreshed_at", "status_refreshed_at_ms"],
    ["prs", "conversation_refreshed_at", "conversation_refreshed_at_ms"],
    ["prs", "refresh_attempted_at", "refresh_attempted_at_ms"],
    ["repositories", "users_fetched_at", "users_fetched_at_ms"],
    ["undo", "before_restored_until", "before_restored_until_ms"],
    ["undo", "before_snooze_until", "before_snooze_until_ms"],
    ["undo", "after_restored_until", "after_restored_until_ms"],
    ["undo", "after_snooze_until", "after_snooze_until_ms"],
    ["undo", "expires", "expires_at_ms"],
  ];
  for (const [table, from, to] of columns)
    db.exec(`ALTER TABLE ${table} RENAME COLUMN ${from} TO ${to}`);

  // Databases older than the baseline kept a tracked-PR restore window that pr_user_state replaced; nothing reads it.
  const tracked = db
    .query<{ name: string }, []>("SELECT name FROM pragma_table_info('inbox_tracked_prs')")
    .all();
  if (tracked.some((column) => column.name === "restored_until"))
    db.exec("ALTER TABLE inbox_tracked_prs DROP COLUMN restored_until");
}

/** Active time is personal effort on a review, recorded as idempotent browser segments. */
function activeTime(db: Database): void {
  db.exec(`CREATE TABLE review_active_time (
    id INTEGER PRIMARY KEY,
    review_id TEXT NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
    client_id TEXT NOT NULL UNIQUE,
    head_sha TEXT,
    started_at_ms INTEGER NOT NULL,
    ended_at_ms INTEGER NOT NULL CHECK(ended_at_ms >= started_at_ms)
  );
  CREATE INDEX review_active_time_review ON review_active_time(review_id,started_at_ms);`);
}

/**
 * Rehash captured edits in place without resetting their review state or anchor references.
 *
 * Missing legacy text stays untouched. New collisions remain position-dependent so migration
 * cannot spread approval to another occurrence. Only rows at the same coordinates are merged.
 *
 * Coordinates and source membership have not changed. Keep comparison and Viewed receipts:
 * clearing them would refresh every historical PR and could reimport stale remote approvals.
 */
function indentationInsensitiveHunks(db: Database): void {
  const rows = db
    .query<{ id: string; diff_text: string }, []>(
      "SELECT id,diff_text FROM logical_hunks WHERE kind='' AND diff_text IS NOT NULL",
    )
    .all();
  const update = db.query("UPDATE logical_hunks SET hash=? WHERE id=?");
  for (const row of rows) update.run(storedHunkHash(row.diff_text), row.id);

  const collisions = db
    .query<{ review_id: string; path: string; hash: string }, []>(`SELECT review_id,path,hash
    FROM logical_hunks WHERE kind='' GROUP BY review_id,path,hash HAVING count(*)>1`)
    .all();
  resolveHunkCollisions(db, collisions);
}

/** Merge edits at the same position. Reviewers must approve identical edits elsewhere separately. */
function resolveHunkCollisions(
  db: Database,
  collisions: { review_id: string; path: string; hash: string }[],
): void {
  for (const collision of collisions) {
    const candidates = db
      .query<{ id: string; old_line: number; new_line: number }, [string, string, string]>(
        "SELECT id,old_line,new_line FROM logical_hunks WHERE review_id=? AND path=? AND hash=? AND kind='' ORDER BY rowid",
      )
      .all(collision.review_id, collision.path, collision.hash);
    const positions = new Map<string, string>();
    for (const candidate of candidates) {
      const position = `${candidate.old_line}:${candidate.new_line}`;
      const existing = positions.get(position);
      if (existing) mergeHunksAtSamePosition(db, candidate.id, existing);
      else positions.set(position, candidate.id);
    }
    if (positions.size < 2) continue;
    db.query(
      "UPDATE logical_hunks SET duplicate=1 WHERE review_id=? AND path=? AND hash=? AND kind=''",
    ).run(collision.review_id, collision.path, collision.hash);
    db.query(`UPDATE thread_anchors SET hunk_duplicate=1 WHERE hunk_id IN
      (SELECT id FROM logical_hunks WHERE review_id=? AND path=? AND hash=? AND kind='')`).run(
      collision.review_id,
      collision.path,
      collision.hash,
    );
  }
}

/** Hash the original source lines, including absent final newlines, from captureHunkTexts' standalone body. */
function storedHunkHash(text: string): string {
  const deleted: string[] = [];
  const added: string[] = [];
  let previous: string[] | undefined;
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    if (line.startsWith("-") || line.startsWith("+")) {
      previous = line.startsWith("-") ? deleted : added;
      previous.push(line.slice(1));
    } else if (line.startsWith("\\ No newline at end of file") && previous?.length) {
      previous[previous.length - 1] = previous[previous.length - 1].replace(/\n$/, "");
    }
  }
  return createHash("sha256").update(hunkHashInput(deleted, added)).digest("hex");
}

/** Merge the hunks without losing their review state, comments, or observations. */
function mergeHunksAtSamePosition(db: Database, from: string, to: string): void {
  db.query(`UPDATE logical_hunks AS target SET
    follow_up=max(target.follow_up,source.follow_up),duplicate=max(target.duplicate,source.duplicate),
    seen_at=coalesce(min(target.seen_at,source.seen_at),target.seen_at,source.seen_at),
    reviewed_at=coalesce(max(target.reviewed_at,source.reviewed_at),target.reviewed_at,source.reviewed_at),
    reviewed_head=CASE WHEN target.reviewed_at IS NULL OR source.reviewed_at>target.reviewed_at
      THEN source.reviewed_head ELSE target.reviewed_head END,
    since_review=CASE WHEN target.since_review='existing' OR source.since_review='existing'
      THEN 'existing' ELSE coalesce(target.since_review,source.since_review) END,
    local_head=CASE WHEN source.local_head=(SELECT local_reconciled_head FROM reviews WHERE id=target.review_id)
      THEN source.local_head ELSE coalesce(target.local_head,source.local_head) END,
    pr_head=CASE WHEN source.pr_head=(SELECT pr_reconciled_head FROM reviews WHERE id=target.review_id)
      THEN source.pr_head ELSE coalesce(target.pr_head,source.pr_head) END,
    pr_reviewable=max(target.pr_reviewable,source.pr_reviewable)
    FROM logical_hunks AS source WHERE target.id=? AND source.id=?`).run(to, from);
  db.query("UPDATE thread_anchors SET hunk_id=? WHERE hunk_id=?").run(to, from);
  db.query(`INSERT OR IGNORE INTO logical_hunk_observations
    (logical_hunk_id,comparison_head_sha,comparison_base_sha,observed_at,old_line,new_line)
    SELECT ?,comparison_head_sha,comparison_base_sha,observed_at,old_line,new_line
    FROM logical_hunk_observations WHERE logical_hunk_id=?`).run(to, from);
  db.query("DELETE FROM logical_hunk_observations WHERE logical_hunk_id=?").run(from);
  db.query("DELETE FROM logical_hunks WHERE id=?").run(from);
}

/** Declarations are disposable, review-owned data pinned to an explicit comparison and parser version. */
function symbolIndexes(db: Database): void {
  db.exec(`CREATE TABLE symbol_indexes (
    id INTEGER PRIMARY KEY,
    review_id TEXT NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
    revision TEXT NOT NULL, path TEXT NOT NULL, old_path TEXT NOT NULL,
    indexer_version TEXT NOT NULL, symbols_json TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    UNIQUE(review_id,revision,path,old_path,indexer_version)
  );`);
}

/** Legacy captures have no focus evidence; preserve them rather than discard existing history. */
function seenHunks(db: Database): void {
  db.exec(`ALTER TABLE logical_hunks ADD COLUMN seen_at TEXT;
    UPDATE logical_hunks SET seen_at=COALESCE(
      (SELECT min(observed_at) FROM logical_hunk_observations WHERE logical_hunk_id=logical_hunks.id),
      strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    WHERE since_review='existing' OR EXISTS (
      SELECT 1 FROM logical_hunk_observations WHERE logical_hunk_id=logical_hunks.id);`);
}

/** Waiting is a personal review cycle, not a property of the shared PR or its latest review. */
function waitingOnAuthor(db: Database): void {
  db.exec(
    "ALTER TABLE pr_user_state ADD COLUMN waiting_on_author INTEGER NOT NULL DEFAULT 0 CHECK(waiting_on_author IN (0,1));",
  );
}

/** Keep refresh bookkeeping on PRs and missing GitHub coordinates on canonical messages. */
function cachedPullRequests(db: Database): void {
  db.exec(`ALTER TABLE prs ADD COLUMN metadata_json TEXT;
    ALTER TABLE prs ADD COLUMN metadata_refreshed_at INTEGER;
    ALTER TABLE prs ADD COLUMN status_refreshed_at INTEGER;
    ALTER TABLE prs ADD COLUMN conversation_refreshed_at INTEGER;
    ALTER TABLE prs ADD COLUMN status_viewer TEXT;
    ALTER TABLE prs ADD COLUMN conversation_viewer TEXT;
    ALTER TABLE prs ADD COLUMN refresh_attempted_at INTEGER;
    ALTER TABLE prs ADD COLUMN refresh_error TEXT;
    ALTER TABLE inbox_tracked_prs ADD COLUMN checked_at INTEGER;
    ALTER TABLE review_messages ADD COLUMN github_context TEXT;
    ALTER TABLE review_threads ADD COLUMN github_thread TEXT;`);
}

/** Keep stable hunk content separate from each comparison's observed position. */
function hunkHistory(db: Database): void {
  db.exec(`ALTER TABLE logical_hunks ADD COLUMN diff_text TEXT;
    CREATE TABLE logical_hunk_observations (
      id INTEGER PRIMARY KEY,
      logical_hunk_id TEXT NOT NULL REFERENCES logical_hunks(id) ON DELETE CASCADE,
      comparison_head_sha TEXT NOT NULL, comparison_base_sha TEXT NOT NULL,
      observed_at TEXT, old_line INTEGER NOT NULL, new_line INTEGER NOT NULL,
      UNIQUE(logical_hunk_id,comparison_head_sha,comparison_base_sha)
    );`);
}

/** Historical membership is independent of checkbox progress and inbox attention. */
function sinceReview(db: Database): void {
  db.exec(`ALTER TABLE logical_hunks ADD COLUMN since_review TEXT CHECK(since_review IN ('existing','new'));
    ALTER TABLE pr_reviews ADD COLUMN comparison_base_sha TEXT;`);
}

/** Keep personal resolution on canonical messages, separate from GitHub inline-thread state. */
function prCommentResolutions(db: Database): void {
  db.exec(
    "ALTER TABLE review_messages ADD COLUMN biff_resolved INTEGER CHECK(biff_resolved IN (0,1));",
  );
}

/** A comparison changing is pending work; PR-wide failures do not belong on every file. */
function viewedSyncErrors(db: Database): void {
  db.exec(`ALTER TABLE reviews ADD COLUMN viewed_sync_error TEXT;
    UPDATE review_files SET sync_error=NULL WHERE sync_error='PR changed while synchronizing Viewed flags; retrying on the next refresh';`);
}

/** Keep review attention separate from message receipts and per-hunk approvals. */
function reviewChanges(db: Database): void {
  db.exec(`ALTER TABLE pr_user_state ADD COLUMN new_changes INTEGER NOT NULL DEFAULT 0 CHECK(new_changes IN (0,1));
    ALTER TABLE pr_user_state ADD COLUMN changes_version INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE pr_user_state ADD COLUMN changes_viewer TEXT;
    ALTER TABLE pr_user_state ADD COLUMN last_review_id INTEGER REFERENCES pr_reviews(id);`);
}

/** Recover tip identities from accepted captures without reading or changing a working copy. */
function reviewChangeIds(db: Database): void {
  db.exec(`ALTER TABLE review_commits ADD COLUMN change_id TEXT;
    CREATE TABLE review_repositories (
      id INTEGER PRIMARY KEY, review_id TEXT NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
      repository TEXT NOT NULL COLLATE NOCASE, UNIQUE(review_id,repository)
    );
    CREATE INDEX review_commits_change ON review_commits(change_id) WHERE change_id IS NOT NULL;
    -- Captures contain full patches: extract and index their metadata once, not once per commit.
    CREATE TEMP TABLE observed_tip_changes (id INTEGER PRIMARY KEY,commit_sha TEXT NOT NULL UNIQUE,change_id TEXT NOT NULL);
    INSERT OR IGNORE INTO observed_tip_changes (commit_sha,change_id)
      SELECT json_extract(unit.value,'$.commit_id'), json_extract(unit.value,'$.change_id')
      FROM review_snapshots s, json_each(json_array(
        json_extract(s.snapshot_json,'$.bookmarkTip'), json_extract(s.snapshot_json,'$.tip'), json_extract(s.snapshot_json,'$.selected')
      )) unit
      WHERE json_extract(unit.value,'$.commit_id') IS NOT NULL
        AND length(json_extract(unit.value,'$.change_id'))=32 AND json_extract(unit.value,'$.change_id') NOT GLOB '*[^k-z]*';
    UPDATE review_commits SET change_id=(SELECT observed.change_id FROM observed_tip_changes observed WHERE observed.commit_sha=review_commits.commit_sha)
      WHERE commit_sha IN (SELECT commit_sha FROM observed_tip_changes);
    DROP TABLE observed_tip_changes;`);
}

/** Sessions are disposable during this upgrade; durable reviews and registrations remain intact. */
function workspaceSnapshots(db: Database): void {
  db.exec(`CREATE TABLE review_snapshots (
      id TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE, workspace_id TEXT NOT NULL,
      captured_at TEXT NOT NULL, snapshot_json TEXT NOT NULL
    );
    CREATE INDEX review_snapshots_workspace ON review_snapshots(workspace_id);
    DROP TABLE agent_sessions;
    CREATE TABLE agent_sessions (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, agent_session TEXT NOT NULL,
      snapshot_id TEXT NOT NULL REFERENCES review_snapshots(id),
      review_id TEXT NOT NULL REFERENCES reviews(id), discussion_scope TEXT NOT NULL,
      sequence INTEGER NOT NULL, human_sequence INTEGER NOT NULL, acknowledged INTEGER NOT NULL,
      updated_at TEXT NOT NULL, finished INTEGER NOT NULL, finished_threads TEXT
    );
    CREATE INDEX agent_sessions_workspace ON agent_sessions(workspace_id,agent_session);
    CREATE TABLE agent_session_threads (
      id INTEGER PRIMARY KEY, session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL, human_sequence INTEGER NOT NULL, fingerprint TEXT NOT NULL,
      UNIQUE(session_id,thread_id)
    );
    CREATE TABLE agent_session_messages (
      id INTEGER PRIMARY KEY, session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
      message_id TEXT NOT NULL, sequence INTEGER NOT NULL, body_hash TEXT NOT NULL,
      UNIQUE(session_id,message_id)
    );`);
}

/**
 * Drop a redundant column and name another after what it holds.
 *
 * `agent_sessions.discussion_scope` held an alias of the review in `review_id`, so sessions keep only the ID.
 * `local_reviews.scope` holds the working copy and bookmark that select a local review, as JSON.
 */
function columnNames(db: Database): void {
  db.exec(`ALTER TABLE agent_sessions DROP COLUMN discussion_scope;
    ALTER TABLE local_reviews RENAME COLUMN scope TO workspace_bookmark;`);
}

/**
 * Drop `review_threads.forked_from`.
 *
 * GitHub import used to copy a thread when a review published older text while its author kept
 * editing, and this column named the original. Publishing now locks the draft, and the import keeps
 * an edited message unsent instead of copying its thread, so nothing writes or reads the column.
 */
function unforkedThreads(db: Database): void {
  db.exec("ALTER TABLE review_threads DROP COLUMN forked_from;");
}

/**
 * Drop `review_messages.publication_pending`.
 *
 * Publishing used to mark messages pending, post them outside the discussion's write queue, and
 * merge the receipts back afterwards. It now posts and saves receipts in one thread change, so a
 * message is either published or local. A daemon that stops mid-publish leaves it local, and the
 * next conversation refresh links what GitHub accepted by its marker.
 */
function unpendingMessages(db: Database): void {
  db.exec("ALTER TABLE review_messages DROP COLUMN publication_pending;");
}

/**
 * Drop what GitHub Viewed sync kept: each file's last known GitHub flag, the synced head, and its errors.
 *
 * Saving progress now sets the Viewed checkbox directly, and nothing imports GitHub's flags, so the
 * unreview time that stopped an import from re-approving a hunk goes too.
 */
function pushOnlyViewed(db: Database): void {
  db.exec(`DROP TABLE review_files;
    ALTER TABLE reviews DROP COLUMN viewed_sync_head;
    ALTER TABLE reviews DROP COLUMN viewed_sync_base;
    ALTER TABLE reviews DROP COLUMN viewed_sync_error;
    ALTER TABLE logical_hunks DROP COLUMN unreviewed_at_ms;`);
}

/**
 * Drop the jj change IDs of PR heads and bookmark tips, and the GitHub repositories of local reviews.
 *
 * They let a local review link to a PR whose head was an amended or rebased copy of the bookmark tip.
 * Links now need the exact commit, and reviews that already linked stay merged.
 */
function exactCommitLinks(db: Database): void {
  db.exec(`DROP TABLE review_repositories;
    DROP INDEX review_commits_change;
    ALTER TABLE review_commits DROP COLUMN change_id;`);
}

/**
 * Rename `thread_comparisons` to `thread_attachment_heads`.
 *
 * It holds the PR head and base whose thread attachments were last computed. "Comparison" alone
 * suggested a diff, and the rename keeps "hunk" as the only name for Biff's review unit.
 */
function threadAttachmentHeads(db: Database): void {
  db.exec("ALTER TABLE thread_comparisons RENAME TO thread_attachment_heads;");
}

/**
 * Rename each finished session thread's `hunk.change` to `hunk.hunk`.
 *
 * A comment's hunk anchor now names the anchored hunk's identity `hunk`, not `change`.
 * Finished agent sessions keep their threads as JSON in `agent_sessions.finished_threads`,
 * the only place the anchor is stored as JSON; `thread_anchors` stores it in columns.
 * I.e. `[{"hunk":{"change":{"path":"a.ts",…},"offset":2}}]` becomes
 * `[{"hunk":{"hunk":{"path":"a.ts",…},"offset":2}}]`. Threads without an anchor stay as they are.
 */
function hunkAnchors(db: Database): void {
  const rows = db
    .query<{ id: string; finished_threads: string }, []>(
      "SELECT id,finished_threads FROM agent_sessions WHERE finished_threads IS NOT NULL",
    )
    .all();
  for (const row of rows) {
    const threads = JSON.parse(row.finished_threads) as { hunk?: Record<string, unknown> }[];
    for (const thread of threads) {
      if (!thread.hunk || !("change" in thread.hunk)) continue;
      const anchor = thread.hunk;
      anchor.hunk = anchor.change;
      delete anchor.change;
    }
    db.query("UPDATE agent_sessions SET finished_threads=? WHERE id=?").run(
      JSON.stringify(threads),
      row.id,
    );
  }
}

/**
 * Stamp the PR rows Biff writes itself, so a GitHub import that started earlier leaves them alone.
 *
 * `biff_changed_at_ms` is when Biff last recorded its own review, published, edited, deleted or linked a
 * message, or resolved or reopened a thread. An import that started at or before that time skips the
 * row. Existing rows start unstamped, which every import may overwrite, as before.
 */
function biffChangeStamps(db: Database): void {
  db.exec(`ALTER TABLE pr_reviews ADD COLUMN biff_changed_at_ms INTEGER;
    ALTER TABLE review_messages ADD COLUMN biff_changed_at_ms INTEGER;
    ALTER TABLE review_threads ADD COLUMN biff_changed_at_ms INTEGER;`);
}

/**
 * Replace the review-request and archive flags with times, so the inbox compares GitHub's timestamps.
 *
 * - `prs.review_requested_at_ms` is when GitHub last requested the viewer's review, while that request is
 *   outstanding. Only an outstanding request (`review_requested=1`) gets a time, and the migration time
 *   stands in for GitHub's.
 * - `pr_user_state.archived_at_ms` is when the reader archived the PR. An archive takes the last status
 *   refresh that saw no request, since Archive removes the request, or the migration time. A newer
 *   request wakes an archive, so an archive with an outstanding request stays asleep: both get the
 *   migration time. This runs before `review_requested` is dropped.
 * - `undo` rows expire within a minute, so they are deleted rather than converted.
 * - `inbox_tracked_prs.archived_at_ms` holds automatic archives, so its name says so.
 */
function reviewRequestTimes(db: Database): void {
  const now = Date.now();
  db.query(`ALTER TABLE pr_user_state ADD COLUMN archived_at_ms INTEGER`).run();
  db.query(`UPDATE pr_user_state SET archived_at_ms=COALESCE(
      (SELECT CASE WHEN review_requested=0 THEN status_refreshed_at_ms END FROM prs WHERE prs.id=pr_user_state.id),?)
    WHERE archived=1`).run(now);
  db.query(`ALTER TABLE prs ADD COLUMN review_requested_at_ms INTEGER`).run();
  db.query(`UPDATE prs SET review_requested_at_ms=? WHERE review_requested=1`).run(now);
  db.exec(`ALTER TABLE pr_user_state DROP COLUMN archived;
    ALTER TABLE prs DROP COLUMN review_requested;
    DELETE FROM undo;
    ALTER TABLE undo ADD COLUMN before_archived_at_ms INTEGER;
    ALTER TABLE undo ADD COLUMN after_archived_at_ms INTEGER;
    ALTER TABLE undo DROP COLUMN before_archived;
    ALTER TABLE undo DROP COLUMN after_archived;
    ALTER TABLE inbox_tracked_prs RENAME COLUMN archived_at_ms TO auto_archived_at_ms;`);
}

/**
 * Drop `pr_approvers`; approvers are now each reviewer's latest decision in `pr_reviews`.
 *
 * An approver whose approval isn't among the PR's saved reviews would vanish, so those PRs forget the
 * `updatedAt` their conversation was imported at, and the next inbox refresh reads every page again.
 */
function derivedApprovers(db: Database): void {
  db.exec(`UPDATE prs SET activity_updated=NULL WHERE id IN (
      SELECT a.pr_id FROM pr_approvers a WHERE NOT EXISTS (
        SELECT 1 FROM pr_reviews r WHERE r.pr_id=a.pr_id AND r.login=a.login COLLATE NOCASE
          AND r.state='APPROVED' AND r.remote_deleted_at IS NULL));
    DROP TABLE pr_approvers;`);
}

/**
 * Name the conversation's cache key, keep one refresh error per PR, and drop the discussion version.
 *
 * - `prs.activity_updated` becomes `conversation_pr_updated_at`: GitHub's `updatedAt` when the
 *   conversation was last imported completely.
 * - `activity_error` held the inbox's failures and `refresh_error` the PR page's. A PR keeps one
 *   error, preferring the PR page's.
 * - `discussion_version` guarded whole imports; change stamps on rows replaced it.
 * - Nothing reads `head_author`, the head commit's author.
 * - Older imports saved some messages without their text (`body_known=0`), some replies without their
 *   thread, and some reviews without knowing whether they had a body. Those PRs forget their cache
 *   key, so the next inbox refresh reads every page again.
 */
function separatePrReads(db: Database): void {
  db.exec(`ALTER TABLE prs RENAME COLUMN activity_updated TO conversation_pr_updated_at;
    UPDATE prs SET refresh_error=COALESCE(refresh_error,activity_error);
    ALTER TABLE prs DROP COLUMN activity_error;
    ALTER TABLE prs DROP COLUMN discussion_version;
    ALTER TABLE prs DROP COLUMN head_author;
    UPDATE prs SET conversation_pr_updated_at=NULL WHERE EXISTS (
        SELECT 1 FROM review_messages m JOIN review_threads t ON t.id=m.thread_id
        WHERE m.github_pr=prs.id AND m.github_id IS NOT NULL AND m.remote_deleted_at IS NULL
          AND (m.body_known=0 OR t.thread_key IS NULL))
      OR EXISTS (SELECT 1 FROM pr_reviews r WHERE r.pr_id=prs.id AND r.has_body IS NULL
        AND r.remote_deleted_at IS NULL);`);
}

/**
 * Drop `pr_user_state.waiting_on_author`; Waiting follows from my latest review and new changes.
 *
 * See `reviewWaitingStatus`.
 */
function derivedWaiting(db: Database): void {
  db.exec("ALTER TABLE pr_user_state DROP COLUMN waiting_on_author;");
}

/**
 * Drop `review_messages.body_known`; every import now saves a message's text.
 *
 * Older inbox refreshes saved some GitHub messages without text (`body_known=0`). Version 46 made
 * their PRs import again, which fills the text in. A message still without text is marked deleted
 * rather than shown empty, and its PR imports again; the import brings it back with its text.
 */
function knownMessageText(db: Database): void {
  db.query(`UPDATE prs SET conversation_pr_updated_at=NULL WHERE id IN (
      SELECT github_pr FROM review_messages WHERE body_known=0 AND remote_deleted_at IS NULL)`).run();
  db.query(
    "UPDATE review_messages SET remote_deleted_at=? WHERE body_known=0 AND remote_deleted_at IS NULL",
  ).run(new Date().toISOString());
  db.exec("ALTER TABLE review_messages DROP COLUMN body_known;");
}

/**
 * Drop the `undo` table; Undo now sets the personal state that the triage command answered with.
 */
function stateUndo(db: Database): void {
  db.exec("DROP TABLE undo;");
}

/**
 * Name every thread's kind after where the thread started.
 *
 * - NULL, a thread started in Biff, becomes `biff`.
 * - `review`, a comment in the unsent GitHub review, becomes `pendingReview`.
 * - `github`, a thread started on GitHub, stays `github`.
 *
 * SQLite can't change a column's CHECK in place. Rebuilding `review_threads` means dropping it,
 * and with foreign keys on, that deletes every message through `ON DELETE CASCADE`. So this
 * renames the old column, adds `kind` again with the new CHECK, copies the values over, and drops
 * the old column. SQLite requires a default for a new NOT NULL column; every write still names
 * its kind.
 *
 * Finished agent sessions keep their threads as JSON in `agent_sessions.finished_threads`. A
 * session only ever kept Biff threads, so each of those threads gets `"kind":"biff"`.
 */
function threadKinds(db: Database): void {
  db.exec(`ALTER TABLE review_threads RENAME COLUMN kind TO old_kind;
    ALTER TABLE review_threads ADD COLUMN kind TEXT NOT NULL DEFAULT 'biff'
      CHECK(kind IN ('biff','pendingReview','github'));
    UPDATE review_threads SET kind=CASE old_kind
      WHEN 'review' THEN 'pendingReview' WHEN 'github' THEN 'github' ELSE 'biff' END;
    ALTER TABLE review_threads DROP COLUMN old_kind;`);

  const rows = db
    .query<{ id: string; finished_threads: string }, []>(
      "SELECT id,finished_threads FROM agent_sessions WHERE finished_threads IS NOT NULL",
    )
    .all();
  for (const row of rows) {
    const threads = JSON.parse(row.finished_threads) as Record<string, unknown>[];
    db.query("UPDATE agent_sessions SET finished_threads=? WHERE id=?").run(
      JSON.stringify(threads.map((thread) => ({ ...thread, kind: "biff" }))),
      row.id,
    );
  }
}

/**
 * Name the unsent GitHub review's tables after GitHub's own term, a pending review.
 *
 * `review_draft_state` becomes `pending_reviews` and `review_draft_receipts` becomes
 * `pending_review_receipts`. No other table references them, so renaming keeps every row.
 */
function pendingReviews(db: Database): void {
  db.exec(`ALTER TABLE review_draft_state RENAME TO pending_reviews;
    ALTER TABLE review_draft_receipts RENAME TO pending_review_receipts;`);
}

/**
 * Call a registered working copy a working copy, as the UI does, instead of a workspace.
 *
 * - The `workspaces` table becomes `working_copies`.
 * - `reviews.local_workspace` becomes `local_working_copy`.
 * - `local_reviews.workspace_bookmark` becomes `working_copy_bookmark`; it holds the working copy
 *   and bookmark that select a local review.
 * - `review_snapshots.workspace_id` and `agent_sessions.workspace_id` become `working_copy_id`, and
 *   their indexes are renamed to match.
 * - Each saved snapshot's `workspace` key becomes `workingCopy`, so `readSnapshot` can return old
 *   snapshots as they are. Its digest is recomputed from the new JSON, as `acceptSnapshot` would.
 *
 * Local aliases keep their `jj/<workingCopy>/<review>` text, so existing aliases stay valid.
 */
function workingCopies(db: Database): void {
  db.exec(`ALTER TABLE workspaces RENAME TO working_copies;
    ALTER TABLE reviews RENAME COLUMN local_workspace TO local_working_copy;
    ALTER TABLE local_reviews RENAME COLUMN workspace_bookmark TO working_copy_bookmark;
    ALTER TABLE review_snapshots RENAME COLUMN workspace_id TO working_copy_id;
    DROP INDEX review_snapshots_workspace;
    CREATE INDEX review_snapshots_working_copy ON review_snapshots(working_copy_id);
    ALTER TABLE agent_sessions RENAME COLUMN workspace_id TO working_copy_id;
    DROP INDEX agent_sessions_workspace;
    CREATE INDEX agent_sessions_working_copy ON agent_sessions(working_copy_id,agent_session);`);

  const rows = db
    .query<{ id: string; snapshot_json: string }, []>(
      "SELECT id,snapshot_json FROM review_snapshots",
    )
    .all();
  for (const row of rows) {
    const snapshot = JSON.parse(row.snapshot_json) as Record<string, unknown>;
    const json = JSON.stringify(renameKey(snapshot, "workspace", "workingCopy"));
    db.query("UPDATE review_snapshots SET snapshot_json=?,digest=? WHERE id=?").run(
      json,
      createHash("sha256").update(json).digest("hex"),
      row.id,
    );
  }
}

/**
 * Name the discussion version at the reader's last change `human_change_version`, and a local
 * review's key `reviewKey`.
 *
 * - `reviews.human_sequence` and `review_threads.human_sequence` become `human_change_version`.
 * - `agent_sessions.finished_human_sequence` becomes `finished_human_change_version`.
 * - A finished session keeps its threads as JSON in `finished_threads`, and each thread's
 *   `humanSequence` becomes `humanChangeVersion`.
 * - Each saved snapshot's `progressScope` becomes `reviewKey`, and its digest is recomputed from the
 *   new JSON, as `acceptSnapshot` would.
 */
function humanChangeVersions(db: Database): void {
  db.exec(`ALTER TABLE reviews RENAME COLUMN human_sequence TO human_change_version;
    ALTER TABLE review_threads RENAME COLUMN human_sequence TO human_change_version;
    ALTER TABLE agent_sessions RENAME COLUMN finished_human_sequence TO finished_human_change_version;`);

  const sessions = db
    .query<{ id: string; finished_threads: string }, []>(
      "SELECT id,finished_threads FROM agent_sessions WHERE finished_threads IS NOT NULL",
    )
    .all();
  for (const session of sessions) {
    const threads = JSON.parse(session.finished_threads) as Record<string, unknown>[];
    db.query("UPDATE agent_sessions SET finished_threads=? WHERE id=?").run(
      JSON.stringify(
        threads.map((thread) => renameKey(thread, "humanSequence", "humanChangeVersion")),
      ),
      session.id,
    );
  }

  const snapshots = db
    .query<{ id: string; snapshot_json: string }, []>(
      "SELECT id,snapshot_json FROM review_snapshots",
    )
    .all();
  for (const snapshot of snapshots) {
    const json = JSON.stringify(
      renameKey(
        JSON.parse(snapshot.snapshot_json) as Record<string, unknown>,
        "progressScope",
        "reviewKey",
      ),
    );
    db.query("UPDATE review_snapshots SET snapshot_json=?,digest=? WHERE id=?").run(
      json,
      createHash("sha256").update(json).digest("hex"),
      snapshot.id,
    );
  }
}

/**
 * Delete each review snapshot unless an agent session references it.
 *
 * `openDiff` saved one to three snapshots per review load, and nothing deleted them. By December
 * 2026 there were 1,440 snapshots holding about 1 GB of patches, and agent sessions referenced 7.
 * Each pass selects at most 100 IDs and deletes those snapshots, so it never loads their JSON.
 * `Storage` reclaims the freed pages with VACUUM after migrations finish.
 */
function unreferencedSnapshots(db: Database): void {
  const deleteBatch = db.query(`DELETE FROM review_snapshots WHERE id IN (
    SELECT id FROM review_snapshots
    WHERE NOT EXISTS (SELECT 1 FROM agent_sessions WHERE agent_sessions.snapshot_id=review_snapshots.id)
    LIMIT 100)`);
  while (deleteBatch.run().changes > 0);
}

/**
 * Keep the file stamps of live Git working trees in their own table, keyed by `worktree:` version.
 *
 * `contents` used to find a version's stamps by scanning the working copy's snapshot JSON. Now only
 * agent sessions save snapshots, so `openDiff` records the stamps here instead. Migration 54 left
 * only the snapshots that agent sessions reference, so copying their stamps reads a few rows.
 */
function gitWorkingTrees(db: Database): void {
  db.exec(`CREATE TABLE git_working_trees (
      id INTEGER PRIMARY KEY,
      working_copy_id TEXT NOT NULL REFERENCES working_copies(id) ON DELETE CASCADE,
      version TEXT NOT NULL, working_tree_json TEXT NOT NULL, recorded_at_ms INTEGER NOT NULL,
      UNIQUE(working_copy_id,version)
    );`);
  db.query(`INSERT OR IGNORE INTO git_working_trees (working_copy_id,version,working_tree_json,recorded_at_ms)
    SELECT s.working_copy_id, json_extract(s.snapshot_json,'$.selected.commit_id'),
      json_extract(s.snapshot_json,'$.workingTree'), ?
    FROM review_snapshots s JOIN agent_sessions a ON a.snapshot_id=s.id
    WHERE json_extract(s.snapshot_json,'$.workingTree') IS NOT NULL
      AND s.working_copy_id IN (SELECT id FROM working_copies)`).run(Date.now());
}

/** Rename one key of a JSON object, keeping its place among the other keys. */
function renameKey(
  object: Record<string, unknown>,
  from: string,
  to: string,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(object).map((entry) => [entry[0] === from ? to : entry[0], entry[1]]),
  );
}

/** Call a PR's title, description and branches its overview, as the procedure and the docs do. */
function pullRequestOverviews(db: Database): void {
  db.exec(`ALTER TABLE prs RENAME COLUMN metadata_json TO overview_json;
    ALTER TABLE prs RENAME COLUMN metadata_refreshed_at_ms TO overview_refreshed_at_ms;`);
}

/**
 * Stop recording which GitHub account a PR's new-changes state belongs to.
 *
 * Biff has one reader. Switching `gh` accounts used to reset the PR's New changes and since-review
 * labels, as if a different person were reading.
 */
function oneReader(db: Database): void {
  db.exec("ALTER TABLE pr_user_state DROP COLUMN changes_viewer");
}

/**
 * Move a PR's GitHub state and closure time from `inbox_tracked_prs` to `prs`, and add its merge time.
 *
 * They are GitHub's facts about the PR, not the inbox's bookkeeping. `closed_at_ms` used to hold
 * GitHub's `mergedAt ?? closedAt`, and GitHub closes a PR when it merges it. So a merged PR's
 * saved closure time is also its merge time.
 */
function pullRequestLifecycle(db: Database): void {
  db.exec(`ALTER TABLE prs ADD COLUMN state TEXT CHECK(state IN ('OPEN','CLOSED','MERGED'));
    ALTER TABLE prs ADD COLUMN closed_at_ms INTEGER;
    ALTER TABLE prs ADD COLUMN merged_at_ms INTEGER;
    UPDATE prs SET state=t.state, closed_at_ms=t.closed_at_ms,
      merged_at_ms=CASE WHEN t.state='MERGED' THEN t.closed_at_ms END
      FROM inbox_tracked_prs t WHERE t.id=prs.id;
    ALTER TABLE inbox_tracked_prs DROP COLUMN state;
    ALTER TABLE inbox_tracked_prs DROP COLUMN closed_at_ms;`);
}

/**
 * Remember what the reader left undone when a PR they were asked to review merged.
 *
 * `missed_request` says GitHub still requested their review. `missed_follow_ups` counts their
 * follow-ups. Both are saved once, when Biff sees the merge, and they put the PR in Shipped. PRs
 * that merged before this migration start with neither, because their state at merge is lost.
 */
function missedReviews(db: Database): void {
  db.exec(`ALTER TABLE pr_user_state ADD COLUMN missed_request INTEGER NOT NULL DEFAULT 0 CHECK(missed_request IN (0,1));
    ALTER TABLE pr_user_state ADD COLUMN missed_follow_ups INTEGER NOT NULL DEFAULT 0;`);
}

/**
 * Give saved hunks the same boundaries as the viewer.
 *
 * Keep the original row and its follow-up on the first hunk. Each new hunk
 * inherits the approval and all observed positions, including those before a rebase.
 * A split can leave imports in their own hunk, so the next PR comparison must classify them again.
 */
function splitSavedHunks(db: Database, scope: "replacements" | "long paragraphs" | "jsdoc"): void {
  // Version 60 split replacements at blank lines. Version 61 also splits additions and deletions.
  const filter = {
    replacements: "diff_text GLOB '-*\n+*'",
    "long paragraphs": "diff_text IS NOT NULL",
    jsdoc: "instr(diff_text, '*') > 0",
  }[scope];
  // Read 100 bodies at a time and stop before the rows we insert.
  const last = db
    .query<{ id: number }, []>("SELECT coalesce(max(rowid),0) AS id FROM logical_hunks")
    .get()!.id;
  const hunks = db.query<
    {
      rowid: number;
      id: string;
      review_id: string;
      path: string;
      diff_text: string;
      pr_head: string | null;
    },
    [number, number]
  >(`
    SELECT rowid,id,review_id,path,diff_text,pr_head FROM logical_hunks
    WHERE rowid>? AND rowid<=? AND kind='' AND ${filter} ORDER BY rowid LIMIT 100`);
  let cursor = 0;
  while (true) {
    const rows = hunks.all(cursor, last);
    if (!rows.length) break;
    const changed = [];
    for (const row of rows) {
      cursor = row.rowid;
      // Keep a replacement's removals with the first addition. For a pure deletion, indexOf
      // returns -1, so split is 0 and we divide the deleted lines instead.
      const text = row.diff_text;
      const split = text.startsWith("-") ? text.indexOf("\n+") + 1 : 0;
      const removed = text.slice(0, split);
      // Keep missing-newline markers with their source line for hashing, but ignore them when splitting.
      const lines = text.slice(split).split(/(?<=\n)(?=[+-])/);
      // An empty path gives version 60 its original blank-line breaks even in JS and TS files.
      const cuts = hunkBreaks(
        lines.map((line) => line.slice(1, line.indexOf("\n"))),
        scope === "replacements" ? "" : row.path,
      );
      if (!cuts.length) continue;

      // Clear only the current PR's classification. Keep its head so follow-ups still match.
      if (scope === "long paragraphs" && row.pr_head)
        db.query(
          "UPDATE reviews SET pr_reconciled_base=NULL WHERE id=? AND pr_reconciled_head=?",
        ).run(row.review_id, row.pr_head);

      // Work backwards so each comment moves at most once, even when it starts a hunk.
      const deleted = hunkLineCounts(removed).old;
      let end = lines.length;
      for (const start of cuts.reverse()) {
        const hash = insertParagraph(db, row.id, lines.slice(start, end).join(""), deleted, start);
        changed.push({ review_id: row.review_id, path: row.path, hash });
        end = start;
      }
      const first = removed + lines.slice(0, end).join("");
      const hash = storedHunkHash(first);
      db.query("UPDATE logical_hunks SET hash=?,diff_text=? WHERE id=?").run(hash, first, row.id);
      changed.push({ review_id: row.review_id, path: row.path, hash });
    }
    // A new hunk can match an edit that was already a standalone hunk in this file.
    resolveHunkCollisions(db, changed);
  }
}

/**
 * Copy the original review state to a later hunk.
 *
 * I.e. replacing old line 10 with "a", a blank, then "b" puts "b" at offset 2.
 * Its identity points at the next old line (11), but its patch header names the gap after 10.
 * Apply those offsets to each observation separately because a rebase can move the replacement.
 */
function insertParagraph(
  db: Database,
  parent: string,
  text: string,
  deleted: number,
  start: number,
): string {
  const id = crypto.randomUUID();
  const hash = storedHunkHash(text);
  // A pure deletion advances only the old side. An addition advances past any replaced lines.
  const deletion = text.startsWith("-");
  const oldOffset = deletion ? start : deleted;
  const newOffset = deletion ? 0 : start;
  db.query(`INSERT INTO logical_hunks (id,review_id,path,hash,old_line,new_line,duplicate,local_head,pr_head,
    reviewed_head,reviewed_at,pr_reviewable,since_review,diff_text,seen_at)
    SELECT ?,review_id,path,?,old_line+?,new_line+?,duplicate,local_head,pr_head,
      reviewed_head,reviewed_at,pr_reviewable,since_review,?,seen_at FROM logical_hunks WHERE id=?`).run(
    id,
    hash,
    oldOffset,
    newOffset,
    text,
    parent,
  );
  // Only replacements change from a nonempty old range to a gap in the patch header.
  db.query(`INSERT INTO logical_hunk_observations
    (logical_hunk_id,comparison_head_sha,comparison_base_sha,observed_at,old_line,new_line)
    SELECT ?,comparison_head_sha,comparison_base_sha,observed_at,old_line+?,new_line+?
    FROM logical_hunk_observations WHERE logical_hunk_id=?`).run(
    id,
    deleted ? deleted - 1 : oldOffset,
    newOffset,
    parent,
  );
  // For a replacement, left-side comments stay with the removed lines in the first hunk.
  db.query(`UPDATE thread_anchors SET hunk_id=?,hunk_old_line=hunk_old_line+?,
    hunk_new_line=hunk_new_line+?,line_offset=line_offset-?
    WHERE hunk_id=? AND side=? AND line_offset>=?`).run(
    id,
    oldOffset,
    newOffset,
    start,
    parent,
    deletion ? "LEFT" : "RIGHT",
    start,
  );
  return hash;
}
