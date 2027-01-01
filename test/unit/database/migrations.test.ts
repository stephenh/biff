import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { Storage } from "../../../src/server/database/storage";
import { migrate, schemaMigrations } from "../../../src/server/database/migrations";
import { Database } from "bun:sqlite";
import { createSchema } from "../../../src/server/database/schema";
import { createHash } from "node:crypto";
import { identifyHunks } from "../../../src/shared/diffs/hunkIdentity";
import { parsePatch } from "../../../src/client/viewer/patches";
import { captureHunkTexts } from "../../../src/shared/diffs/hunkText";
import { hunkApprovals, needsPrComparison } from "../../../src/server/reviews/logicalHunks";
import { upsertLogicalHunk } from "../../../src/server/stores/logicalHunkStore";
import { insertReviewIfMissing, newReviewId } from "../../../src/server/reviews/reviews";
import type { ReviewId } from "../../../src/shared/reviews/reviews";

describe("migrations", () => {
  let directory: string;
  let storage: Storage;

  beforeEach(async () => {
    directory = await mkdtemp("/tmp/opencode/biff-migrations-");
    storage = new Storage(`${directory}/state.sqlite`);
  });
  afterEach(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  test("fresh databases start at the consolidated baseline", () => {
    // Given a freshly initialized database
    // When its schema version is read
    const versions = storage.db
      .query("SELECT version FROM schema_migrations ORDER BY version")
      .all();

    // Then historical upgrade bodies are unnecessary
    expect(versions).toEqual([
      { version: 19 },
      { version: 20 },
      { version: 21 },
      { version: 22 },
      { version: 23 },
      { version: 24 },
      { version: 25 },
      { version: 26 },
      { version: 27 },
      { version: 28 },
      { version: 29 },
      { version: 30 },
      { version: 31 },
      { version: 32 },
      { version: 33 },
      { version: 34 },
      { version: 35 },
      { version: 36 },
      { version: 37 },
      { version: 38 },
      { version: 39 },
      { version: 40 },
      { version: 41 },
      { version: 42 },
      { version: 43 },
      { version: 44 },
      { version: 45 },
      { version: 46 },
      { version: 47 },
      { version: 48 },
      { version: 49 },
      { version: 50 },
      { version: 51 },
      { version: 52 },
      { version: 53 },
      { version: 54 },
      { version: 55 },
      { version: 56 },
      { version: 57 },
      { version: 58 },
      { version: 59 },
      { version: 60 },
      { version: 61 },
      { version: 62 },
      { version: 63 },
      { version: 64 },
      { version: 65 },
      { version: 66 },
    ]);
  });

  test("future migrations run once across restarts", async () => {
    // Given existing data and a future column migration
    storage.db.exec("INSERT INTO inbox_preferences VALUES ('authored','example/repo')");
    const migrations = [
      {
        version: 999,
        apply: (db: Storage["db"]) => {
          db.exec(
            "ALTER TABLE inbox_preferences ADD COLUMN extra TEXT NOT NULL DEFAULT 'retained'",
          );
        },
      },
    ];
    migrate(storage.db, migrations);

    // When the daemon reopens the database and encounters the same migration
    await storage.close();
    storage = new Storage(`${directory}/state.sqlite`);
    migrate(storage.db, migrations);

    // Then the column was added once and existing data survived
    expect(storage.db.query("SELECT * FROM inbox_preferences").all()).toEqual([
      { queue_view: "authored", repository: "example/repo", extra: "retained" },
    ]);
  });

  test("failed migrations roll back their schema changes and can retry", () => {
    // Given a migration that fails after its first schema change
    const migration = {
      version: 999,
      apply: (db: Storage["db"]) => {
        db.exec("ALTER TABLE inbox_preferences ADD COLUMN extra TEXT");
        throw new Error("Interrupted upgrade");
      },
    };
    try {
      migrate(storage.db, [migration]);
    } catch {
      /* Retry the same version below. */
    }

    // When a corrected migration retries the same column change
    migrate(storage.db, [
      {
        version: 999,
        apply: (db) => {
          db.exec("ALTER TABLE inbox_preferences ADD COLUMN extra TEXT");
        },
      },
    ]);

    // Then only the completed upgrade is recorded
    expect(
      storage.db.query("SELECT version FROM schema_migrations ORDER BY version").all(),
    ).toEqual([
      { version: 19 },
      { version: 20 },
      { version: 21 },
      { version: 22 },
      { version: 23 },
      { version: 24 },
      { version: 25 },
      { version: 26 },
      { version: 27 },
      { version: 28 },
      { version: 29 },
      { version: 30 },
      { version: 31 },
      { version: 32 },
      { version: 33 },
      { version: 34 },
      { version: 35 },
      { version: 36 },
      { version: 37 },
      { version: 38 },
      { version: 39 },
      { version: 40 },
      { version: 41 },
      { version: 42 },
      { version: 43 },
      { version: 44 },
      { version: 45 },
      { version: 46 },
      { version: 47 },
      { version: 48 },
      { version: 49 },
      { version: 50 },
      { version: 51 },
      { version: 52 },
      { version: 53 },
      { version: 54 },
      { version: 55 },
      { version: 56 },
      { version: 57 },
      { version: 58 },
      { version: 59 },
      { version: 60 },
      { version: 61 },
      { version: 62 },
      { version: 63 },
      { version: 64 },
      { version: 65 },
      { version: 66 },
      { version: 999 },
    ]);
  });

  test("startup does not recreate a table retired by a future migration", async () => {
    // Given a future migration retires a baseline table
    migrate(storage.db, [
      {
        version: 999,
        apply: (db) => {
          db.exec("DROP TABLE inbox_preferences");
        },
      },
    ]);

    // When the daemon restarts
    await storage.close();
    storage = new Storage(`${directory}/state.sqlite`);

    // Then baseline creation does not undo that migration
    expect(
      storage.db.query("SELECT name FROM sqlite_master WHERE name='inbox_preferences'").all(),
    ).toEqual([]);
  });

  test("the snapshot upgrade discards old agent sessions while retaining durable reviews", () => {
    // Given a version-19 database with a disposable session and a durable review
    const db = new Database(":memory:");
    try {
      createSchema(db);
      db.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY);
        INSERT INTO schema_migrations VALUES (19);
        INSERT INTO reviews (id) VALUES ('review');
        INSERT INTO workspaces VALUES ('workspace','Project','/project');
        INSERT INTO agent_sessions VALUES ('old-session','/project','today','{}');`);

      // When the new schema is applied
      migrate(db);

      // Then durable ownership survives while old session URLs are intentionally retired
      expect(db.query("SELECT id FROM reviews").all()).toEqual([{ id: "review" }]);
      expect(db.query("SELECT * FROM working_copies").all()).toEqual([
        { id: "workspace", name: "Project", path: "/project" },
      ]);
      expect(db.query("SELECT id FROM agent_sessions").all()).toEqual([]);
      expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("the waiting upgrade preserves old personal state without inventing a handoff", () => {
    // Given a database from before Waiting with an archived, snoozed PR
    const db = new Database(":memory:");
    try {
      createSchema(db);
      db.exec(
        "INSERT INTO pr_user_state (id,archived,snooze_until) VALUES ('example/repo/1',1,123)",
      );
      // When the migrations through Waiting run
      migrate(
        db,
        schemaMigrations.filter((migration) => migration.version <= 28),
      );
      // Then Waiting defaults to false without changing the user's choices
      expect(
        db.query("SELECT archived,snooze_until,waiting_on_author FROM pr_user_state").get(),
      ).toEqual({ archived: 1, snooze_until: 123, waiting_on_author: 0 });
    } finally {
      db.close();
    }
  });

  test("the seen upgrade preserves legacy history without retaining untouched local hunks", () => {
    // Given a pre-upgrade capture and a local hunk with no encounter evidence
    storage.db.exec(`ALTER TABLE logical_hunks DROP COLUMN seen_at;
      DELETE FROM schema_migrations WHERE version=29;
      INSERT INTO reviews (id) VALUES ('review');
      INSERT INTO logical_hunks (id,review_id,path,hash,old_line,new_line,duplicate) VALUES
        ('captured','review','file.ts','old',1,1,0),('untouched','review','file.ts','local',2,2,0);
      INSERT INTO logical_hunk_observations (logical_hunk_id,comparison_head_sha,comparison_base_sha,observed_at,old_line,new_line)
        VALUES ('captured','head','base','2026-11-01T12:00:00Z',1,1);`);
    // When the encounter upgrade runs
    migrate(storage.db);
    // Then old history remains retained without inventing local encounters
    expect(storage.db.query("SELECT id,seen_at FROM logical_hunks ORDER BY id").all()).toEqual([
      { id: "captured", seen_at: "2026-11-01T12:00:00Z" },
      { id: "untouched", seen_at: null },
    ]);
  });

  test("the indentation upgrade preserves captured hunk IDs and review state", async () => {
    // Given an approved, seen, flagged edit with its original exact-text fingerprint
    const scope = "example/repo/1";
    const review = insertReviewIfMissing(storage.db, scope, newReviewId());
    const oldHash = legacyHash(["  before();\n"], ["  after();\n"]);
    storage.db
      .query(`INSERT INTO logical_hunks
      (id,review_id,path,hash,old_line,new_line,duplicate,diff_text,reviewed_head,reviewed_at,follow_up,seen_at,since_review)
      VALUES ('captured',?,'file.ts',?,1,1,0,?,'head','2026-11-01',1,'2026-10-31','existing')`)
      .run(review.id, oldHash, "-  before();\n+  after();\n");
    // When the upgrade runs and the same edit is subsequently re-indented
    rerunIndentationMigration(storage.db);
    const [current] = await identifyHunks(parsePatch(migrationPatch("\t")));
    const id = upsertLogicalHunk(storage.db, review.id, current);
    // Then the existing entity and all its review evidence survive
    expect(
      storage.db
        .query(
          "SELECT id,reviewed_head,reviewed_at,follow_up,seen_at,since_review FROM logical_hunks WHERE id=?",
        )
        .get(id),
    ).toEqual({
      id: "captured",
      reviewed_head: "head",
      reviewed_at: "2026-11-01",
      follow_up: 1,
      seen_at: "2026-10-31",
      since_review: "existing",
    });
  });

  test("the indentation upgrade leaves legacy missing text and metadata alone", () => {
    // Given a legacy textless hunk and a metadata review unit
    storage.db.exec(`INSERT INTO reviews (id) VALUES ('review');
      INSERT INTO logical_hunks (id,review_id,path,hash,old_line,new_line,duplicate,kind,diff_text) VALUES
      ('legacy','review','file.ts','legacy-hash',1,1,0,'',NULL),
      ('metadata','review','file.ts','metadata-hash',0,0,0,'metadata','old mode 100644\\nnew mode 100755\\n');`);
    // When captured text fingerprints are upgraded
    rerunIndentationMigration(storage.db);
    // Then neither unsupported record is reinterpreted
    expect(storage.db.query("SELECT id,hash FROM logical_hunks ORDER BY id").all()).toEqual([
      { id: "legacy", hash: "legacy-hash" },
      { id: "metadata", hash: "metadata-hash" },
    ]);
  });

  test("the indentation upgrade does not spread approvals across newly identical edits", async () => {
    // Given two differently indented occurrences, only one approved
    const scope = "example/repo/1";
    const review = insertReviewIfMissing(storage.db, scope, newReviewId());
    for (const [index, indent] of ["  ", "\t"].entries()) {
      storage.db
        .query(`INSERT INTO logical_hunks
        (id,review_id,path,hash,old_line,new_line,duplicate,diff_text,reviewed_head,reviewed_at)
        VALUES (?,?, 'file.ts',?,?,?,0,?,?,?)`)
        .run(
          `hunk-${index}`,
          review.id,
          legacyHash([`${indent}before();\n`], [`${indent}after();\n`]),
          1 + index * 19,
          1 + index * 19,
          `-${indent}before();\n+${indent}after();\n`,
          index === 0 ? "head" : null,
          index === 0 ? "2026-11-01" : null,
        );
    }
    // When normalization makes both occurrences share a fingerprint
    rerunIndentationMigration(storage.db);
    const patch = migrationPatch("") + "@@ -20 +20 @@\n-    before();\n+    after();\n";
    const hunks = await identifyHunks(parsePatch(patch));
    const ids = hunks.map((hunk) => upsertLogicalHunk(storage.db, review.id, hunk));
    // Then each occurrence still has its own entity and approval
    expect(
      storage.db
        .query("SELECT id,duplicate,reviewed_at FROM logical_hunks ORDER BY old_line")
        .all(),
    ).toEqual([
      { id: ids[0], duplicate: 1, reviewed_at: "2026-11-01" },
      { id: ids[1], duplicate: 1, reviewed_at: null },
    ]);
  });

  test("the indentation upgrade merges same-position variants without dropping anchors or observations", async () => {
    // Given two historical indentation variants at the same coordinates
    const review = insertReviewIfMissing(storage.db, "example/repo/1", newReviewId());
    for (const [index, indent] of ["  ", "\t"].entries()) {
      storage.db
        .query(`INSERT INTO logical_hunks
        (id,review_id,path,hash,old_line,new_line,duplicate,diff_text,reviewed_head,reviewed_at)
        VALUES (?,?, 'file.ts',?,1,1,0,?,?,?)`)
        .run(
          `hunk-${index}`,
          review.id,
          legacyHash([`${indent}before();\n`], [`${indent}after();\n`]),
          `-${indent}before();\n+${indent}after();\n`,
          index === 1 ? "head" : null,
          index === 1 ? "2026-11-01" : null,
        );
      storage.db
        .query(`INSERT INTO logical_hunk_observations
        (logical_hunk_id,comparison_head_sha,comparison_base_sha,old_line,new_line) VALUES (?,?,'base',1,1)`)
        .run(`hunk-${index}`, `head-${index}`);
    }
    // And a comment references the later variant
    storage.db
      .query(
        "INSERT INTO review_threads (id,review_id,resolved,human_change_version) VALUES ('thread',?,0,0)",
      )
      .run(review.id);
    storage.db
      .exec(`INSERT INTO thread_anchors (thread_id,hunk_id,path,side,line,end_line,commit_id,excerpt)
      VALUES ('thread','hunk-1','file.ts','RIGHT',1,1,'head','excerpt');`);
    // When the identities converge
    rerunIndentationMigration(storage.db);
    // Then the comment still references the canonical surviving hunk
    expect(storage.db.query("SELECT hunk_id FROM thread_anchors").all()).toEqual([
      { hunk_id: "hunk-0" },
    ]);
    expect(
      storage.db
        .query(
          "SELECT logical_hunk_id,comparison_head_sha FROM logical_hunk_observations ORDER BY comparison_head_sha",
        )
        .all(),
    ).toEqual([
      { logical_hunk_id: "hunk-0", comparison_head_sha: "head-0" },
      { logical_hunk_id: "hunk-0", comparison_head_sha: "head-1" },
    ]);
    expect(await hunkApprovals(storage, review.id)).toMatchObject([
      { head: "head", reviewedAt: "2026-11-01" },
    ]);
    expect(storage.db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  test("the indentation upgrade preserves absent-final-newline fingerprints", async () => {
    // Given a captured replacement without a final newline on either side
    const files = parsePatch(
      migrationPatch("  ")
        .replace("-  before();\n", "-  before();\n\\ No newline at end of file\n")
        .replace("+  after();\n", "+  after();\n\\ No newline at end of file\n"),
    );
    const hunks = await identifyHunks(files);
    const text = captureHunkTexts(files, hunks).get(hunks[0])!;
    storage.db.exec("INSERT INTO reviews (id) VALUES ('review')");
    storage.db
      .query(`INSERT INTO logical_hunks (id,review_id,path,hash,old_line,new_line,duplicate,diff_text)
      VALUES ('captured','review','file.ts',?,1,1,0,?)`)
      .run(legacyHash(["  before();"], ["  after();"]), text.diffText);
    // When stored source lines are reconstructed for the new fingerprint
    rerunIndentationMigration(storage.db);
    // Then migration and live hashing agree on the EOF evidence
    expect(storage.db.query("SELECT hash FROM logical_hunks").get()).toEqual({
      hash: hunks[0].hash,
    });
  });

  test("the indentation upgrade preserves comparison receipts", () => {
    // Given cached comparison bookkeeping
    storage.db.exec(`INSERT INTO reviews
      (id,local_reconciled_head,pr_reconciled_head,pr_reconciled_base)
      VALUES ('review','local','head','base');
      INSERT INTO thread_attachment_heads VALUES ('review','head','base');`);
    // When fingerprint classification changes without a new PR head
    rerunIndentationMigration(storage.db);
    // Then historical PRs need no refetch
    expect(
      storage.db
        .query("SELECT local_reconciled_head,pr_reconciled_head,pr_reconciled_base FROM reviews")
        .get(),
    ).toEqual({
      local_reconciled_head: "local",
      pr_reconciled_head: "head",
      pr_reconciled_base: "base",
    });
    expect(storage.db.query("SELECT * FROM thread_attachment_heads").all()).toEqual([
      { review_id: "review", head: "head", base: "base" },
    ]);
  });

  test("the timestamp unit upgrade keeps existing values under the new column names", () => {
    // Given a database from before unit-suffixed timestamps with a refreshed queue
    const db = new Database(":memory:");
    try {
      createSchema(db);
      db.exec("INSERT INTO inbox_queues (queue_view,updated_at) VALUES ('authored',1796079247198)");
      // When all outstanding migrations run
      migrate(db);
      // Then the refresh time survives as epoch milliseconds
      expect(db.query("SELECT updated_at_ms FROM inbox_queues").get()).toEqual({
        updated_at_ms: 1796079247198,
      });
    } finally {
      db.close();
    }
  });

  test("the timestamp unit upgrade drops the pre-baseline tracked-PR restore window", () => {
    // Given a database old enough to keep restored_until on tracked PRs
    const db = new Database(":memory:");
    try {
      createSchema(db);
      db.exec("ALTER TABLE inbox_tracked_prs ADD COLUMN restored_until INTEGER NOT NULL DEFAULT 0");
      // When all outstanding migrations run
      migrate(db);
      // Then the unused column is gone
      expect(
        db
          .query("SELECT name FROM pragma_table_info('inbox_tracked_prs') ORDER BY cid")
          .all()
          .map((column) => (column as { name: string }).name),
      ).toEqual(["id", "view", "auto_archived_at_ms", "checked_at_ms"]);
    } finally {
      db.close();
    }
  });

  test("the column-name upgrade keeps each local review's bookmark lookup", () => {
    // Given a version-34 database, where the lookup column is still named scope
    const db = new Database(":memory:");
    const id = "a".repeat(64) as ReviewId;
    try {
      createSchema(db);
      migrate(
        db,
        schemaMigrations.filter((migration) => migration.version < 52),
      );
      db.exec(`ALTER TABLE local_reviews RENAME COLUMN workspace_bookmark TO scope;
        ALTER TABLE agent_sessions ADD COLUMN discussion_scope TEXT;
        DELETE FROM schema_migrations WHERE version=35;`);
      // And a saved lookup for the main bookmark
      insertReviewIfMissing(db, `jj/ws1/${id}`, id);
      db.query("INSERT INTO local_reviews (scope,review_id) VALUES (?,?)").run(
        '["ws1","main"]',
        id,
      );
      // When the upgrade runs
      migrate(db);
      // Then the lookup is kept under its new name
      expect(db.query("SELECT working_copy_bookmark,review_id FROM local_reviews").all()).toEqual([
        { working_copy_bookmark: '["ws1","main"]', review_id: id },
      ]);
    } finally {
      db.close();
    }
  });

  test("the review-wide sequence upgrade redelivers only to sessions with unacknowledged feedback", () => {
    // Given a version-35 database whose review has a session-era stamp of 5 at discussion version 3
    const db = version35Database();
    try {
      // And one open session that handled everything, and one with feedback it hasn't acknowledged
      db.exec(`INSERT INTO agent_sessions (id,workspace_id,agent_session,snapshot_id,review_id,human_sequence,acknowledged,updated_at,finished) VALUES
        ('caught-up','ws1','agent','snapshot','${"a".repeat(64)}',2,2,'2026-12-04',0),
        ('pending','ws1','agent','snapshot','${"a".repeat(64)}',4,2,'2026-12-04',0);`);
      // When the upgrade runs
      migrate(db);
      // Then the caught-up session acknowledges the new counter and the other starts again from 0
      expect(db.query("SELECT id,acknowledged FROM agent_sessions ORDER BY id").all()).toEqual([
        { id: "caught-up", acknowledged: 5 },
        { id: "pending", acknowledged: 0 },
      ]);
    } finally {
      db.close();
    }
  });

  test("the review-wide sequence upgrade names each session's review with a local alias", () => {
    // Given a version-35 database with a session on a single commit's review
    const db = version35Database();
    try {
      db.exec(`INSERT INTO agent_sessions (id,workspace_id,agent_session,snapshot_id,review_id,human_sequence,acknowledged,updated_at,finished) VALUES
        ('session','ws1','agent','snapshot','${"a".repeat(64)}',0,0,'2026-12-04',0);`);
      // When the upgrade runs
      migrate(db);
      // Then the browser and agent commands can name that review as a local review
      expect(
        db
          .query("SELECT review_id FROM review_aliases WHERE alias=?")
          .get(`jj/ws1/${"a".repeat(64)}`),
      ).toEqual({ review_id: "a".repeat(64) });
    } finally {
      db.close();
    }
  });

  test("the attachment-head upgrade keeps each review's last attached head and base", () => {
    // Given a version-40 database, where the table is still named thread_comparisons
    const db = new Database(":memory:");
    const id = "a".repeat(64) as ReviewId;
    try {
      createSchema(db);
      migrate(db);
      db.exec(`ALTER TABLE thread_attachment_heads RENAME TO thread_comparisons;
        DELETE FROM schema_migrations WHERE version=41;`);
      // And a review whose threads were last attached at head and base
      insertReviewIfMissing(db, "owner/repo/1", id);
      db.query("INSERT INTO thread_comparisons VALUES (?,'head','base')").run(id);
      // When the upgrade runs
      migrate(db);
      // Then the head and base are kept under the new table name
      expect(db.query("SELECT review_id,head,base FROM thread_attachment_heads").all()).toEqual([
        { review_id: id, head: "head", base: "base" },
      ]);
    } finally {
      db.close();
    }
  });

  test("the hunk-anchor upgrade renames a finished session thread's anchored hunk", () => {
    // Given a version-41 database
    const db = new Database(":memory:");
    try {
      createSchema(db);
      migrate(
        db,
        schemaMigrations.filter((migration) => migration.version < 52),
      );
      db.exec("DELETE FROM schema_migrations WHERE version=42");
      // And a finished session whose thread anchor still names its hunk `change`
      const identity = {
        path: "a.ts",
        hash: "h".repeat(64),
        oldLine: 3,
        newLine: 4,
        duplicate: false,
      };
      const threads = [{ id: "thread", hunk: { change: identity, offset: 2, text: "x();" } }];
      db.query(
        `INSERT INTO agent_sessions (id,workspace_id,agent_session,snapshot_id,review_id,finished_human_sequence,acknowledged,updated_at,finished,finished_threads)
        VALUES ('session','ws1','agent','snapshot','review',0,0,'2026-12-05',1,?)`,
      ).run(JSON.stringify(threads));
      // When the upgrade runs
      migrate(db);
      // Then the anchor names the same identity `hunk`
      const row = db.query("SELECT finished_threads FROM agent_sessions").get() as {
        finished_threads: string;
      };
      expect(JSON.parse(row.finished_threads)).toEqual([
        { id: "thread", hunk: { hunk: identity, offset: 2, text: "x();" } },
      ]);
    } finally {
      db.close();
    }
  });

  test("the request-time upgrade dates an archive by the last refresh that saw no request", () => {
    // Given a database from before request times
    const db = new Database(":memory:");
    try {
      createSchema(db);
      migrate(
        db,
        schemaMigrations.filter((migration) => migration.version < 44),
      );
      // And an archived PR whose last status refresh, at 500, saw no request
      db.exec(`INSERT INTO repositories (id) VALUES ('example/repo');
        INSERT INTO prs (id,number,title,url,repository,author,is_draft,updated_at,review_requested,status_refreshed_at_ms)
          VALUES ('example/repo/1',1,'PR','u','example/repo','a',0,'today',0,500);
        INSERT INTO pr_user_state (id,archived) VALUES ('example/repo/1',1);`);
      // When the request-time migration runs
      migrate(db);
      // Then the archive keeps that refresh as its time
      expect(db.query("SELECT archived_at_ms FROM pr_user_state").get()).toEqual({
        archived_at_ms: 500,
      });
    } finally {
      db.close();
    }
  });

  test("the approver upgrade rereads a conversation missing an approver's approval", () => {
    // Given a database from before derived approvers
    const db = new Database(":memory:");
    try {
      createSchema(db);
      migrate(
        db,
        schemaMigrations.filter((migration) => migration.version < 45),
      );
      // And a PR imported at 'today' whose approver has no saved approval
      db.exec(`INSERT INTO repositories (id) VALUES ('example/repo');
        INSERT INTO prs (id,number,title,url,repository,author,is_draft,updated_at,activity_updated)
          VALUES ('example/repo/1',1,'PR','u','example/repo','a',0,'today','today');
        INSERT INTO pr_approvers (pr_id,login) VALUES ('example/repo/1','alice');`);
      // When the approver migration runs
      migrate(db);
      // Then the next inbox refresh reads the PR's whole conversation again
      expect(db.query("SELECT conversation_pr_updated_at FROM prs").get()).toEqual({
        conversation_pr_updated_at: null,
      });
    } finally {
      db.close();
    }
  });

  test("the PR-read upgrade rereads a conversation saved without message text", () => {
    // Given a database from before separate PR reads
    const db = new Database(":memory:");
    try {
      createSchema(db);
      migrate(
        db,
        schemaMigrations.filter((migration) => migration.version < 46),
      );
      // And a PR imported at 'today' whose reply was saved without its text
      insertReviewIfMissing(db, "example/repo/1", "a".repeat(64) as ReviewId);
      db.exec(`INSERT INTO repositories (id) VALUES ('example/repo');
        INSERT INTO prs (id,number,title,url,repository,author,is_draft,updated_at,activity_updated)
          VALUES ('example/repo/1',1,'PR','u','example/repo','a',0,'today','today');
        INSERT INTO review_threads (id,review_id,kind,resolved,human_sequence,thread_key)
          VALUES ('thread','${"a".repeat(64)}','github',0,0,'inline:7');
        INSERT INTO review_messages (id,thread_id,author,body,created_at,sequence,github_pr,github_id,body_known)
          VALUES ('message','thread','user','','today',1,'example/repo/1',7,0);`);
      // When the PR-read migration runs
      migrate(db);
      // Then the next inbox refresh reads the PR's whole conversation again
      expect(db.query("SELECT conversation_pr_updated_at FROM prs").get()).toEqual({
        conversation_pr_updated_at: null,
      });
    } finally {
      db.close();
    }
  });

  test("the message-text upgrade hides a GitHub message still saved without text", () => {
    // Given a database from before every import saved message text
    const db = new Database(":memory:");
    try {
      createSchema(db);
      migrate(
        db,
        schemaMigrations.filter((migration) => migration.version < 48),
      );
      // And a reply saved without its text
      insertReviewIfMissing(db, "example/repo/1", "a".repeat(64) as ReviewId);
      db.exec(`INSERT INTO review_threads (id,review_id,kind,resolved,human_sequence,thread_key)
          VALUES ('thread','${"a".repeat(64)}','github',0,0,'inline:7');
        INSERT INTO review_messages (id,thread_id,author,body,created_at,sequence,github_pr,github_id,body_known)
          VALUES ('message','thread','user','','today',1,'example/repo/1',7,0);`);
      // When the message-text migration runs
      migrate(db);
      // Then the reply is hidden until the next import brings back its text
      expect(
        db.query("SELECT remote_deleted_at IS NOT NULL AS deleted FROM review_messages").get(),
      ).toEqual({ deleted: 1 });
    } finally {
      db.close();
    }
  });

  test("the thread-kind upgrade names each thread after where it started", () => {
    // Given a database from before thread kinds had names
    const db = new Database(":memory:");
    try {
      createSchema(db);
      migrate(
        db,
        schemaMigrations.filter((migration) => migration.version < 50),
      );
      // And a thread started in Biff, a pending review comment, and a thread started on GitHub
      insertReviewIfMissing(db, "example/repo/1", "a".repeat(64) as ReviewId);
      db.exec(`INSERT INTO review_threads (id,review_id,kind,resolved,human_sequence) VALUES
        ('biff','${"a".repeat(64)}',NULL,0,0),
        ('pending','${"a".repeat(64)}','review',0,0),
        ('github','${"a".repeat(64)}','github',0,0);`);

      // When the thread-kind migration runs
      migrate(db);

      // Then each thread names its kind
      expect(db.query("SELECT id,kind FROM review_threads ORDER BY rowid").all()).toEqual([
        { id: "biff", kind: "biff" },
        { id: "pending", kind: "pendingReview" },
        { id: "github", kind: "github" },
      ]);
    } finally {
      db.close();
    }
  });

  test("the thread-kind upgrade names a finished session's threads Biff threads", () => {
    // Given a version-49 database
    const db = new Database(":memory:");
    try {
      createSchema(db);
      migrate(
        db,
        schemaMigrations.filter((migration) => migration.version < 50),
      );
      // And a finished session that kept one thread, from before threads named their kind
      db.query(
        `INSERT INTO agent_sessions (id,workspace_id,agent_session,snapshot_id,review_id,finished_human_sequence,acknowledged,updated_at,finished,finished_threads)
        VALUES ('session','ws1','agent','snapshot','review',0,0,'2026-12-06',1,?)`,
      ).run(JSON.stringify([{ id: "thread", resolved: false }]));

      // When the thread-kind migration runs
      migrate(db);

      // Then the kept thread is a Biff thread
      const row = db.query("SELECT finished_threads FROM agent_sessions").get() as {
        finished_threads: string;
      };
      expect(JSON.parse(row.finished_threads)).toEqual([
        { id: "thread", resolved: false, kind: "biff" },
      ]);
    } finally {
      db.close();
    }
  });

  test("the pending-review upgrade keeps the saved summary and receipts", () => {
    // Given a version-50 database
    const db = new Database(":memory:");
    try {
      createSchema(db);
      migrate(
        db,
        schemaMigrations.filter((migration) => migration.version < 51),
      );
      // And a saved summary with one publication receipt
      insertReviewIfMissing(db, "example/repo/1", "a".repeat(64) as ReviewId);
      db.exec(`INSERT INTO review_draft_state VALUES ('${"a".repeat(64)}',3,'Pending summary','head');
        INSERT INTO review_draft_receipts VALUES ('${"a".repeat(64)}','publication','123');`);

      // When the pending-review migration runs
      migrate(db);

      // Then the summary and its receipt are in the renamed tables
      expect(db.query("SELECT version,body,commit_id FROM pending_reviews").all()).toEqual([
        { version: 3, body: "Pending summary", commit_id: "head" },
      ]);
      expect(db.query("SELECT kind,token FROM pending_review_receipts").all()).toEqual([
        { kind: "publication", token: "123" },
      ]);
    } finally {
      db.close();
    }
  });

  test("the working-copy upgrade renames a saved snapshot's working copy", () => {
    // Given a version-51 database
    const db = new Database(":memory:");
    try {
      createSchema(db);
      migrate(
        db,
        schemaMigrations.filter((migration) => migration.version < 52),
      );
      // And a snapshot saved with its working copy under `workspace`
      const workingCopy = { id: "ws1", name: "Project", path: "/project" };
      db.query(
        "INSERT INTO review_snapshots (id,digest,workspace_id,captured_at,snapshot_json) VALUES ('snapshot','old','ws1','today',?)",
      ).run(JSON.stringify({ workspace: workingCopy, patch: "diff" }));

      // When the working-copy migration runs, before migration 54 deletes unreferenced snapshots
      migrate(
        db,
        schemaMigrations.filter((migration) => migration.version < 54),
      );

      // Then the snapshot names it `workingCopy`, in the renamed column's row
      expect(db.query("SELECT working_copy_id,snapshot_json FROM review_snapshots").get()).toEqual({
        working_copy_id: "ws1",
        snapshot_json: JSON.stringify({ workingCopy, patch: "diff" }),
      });
    } finally {
      db.close();
    }
  });

  test("the human-change-version upgrade renames a finished session thread's version", () => {
    // Given a version-52 database
    const db = new Database(":memory:");
    try {
      createSchema(db);
      migrate(
        db,
        schemaMigrations.filter((migration) => migration.version < 53),
      );
      // And a finished session that kept one thread changed by the reader at version 4
      db.query(
        `INSERT INTO agent_sessions (id,working_copy_id,agent_session,snapshot_id,review_id,finished_human_sequence,acknowledged,updated_at,finished,finished_threads)
        VALUES ('session','ws1','agent','snapshot','review',4,0,'2026-12-06',1,?)`,
      ).run(JSON.stringify([{ id: "thread", humanSequence: 4, kind: "biff" }]));

      // When the human-change-version migration runs
      migrate(db);

      // Then the kept thread names its version `humanChangeVersion`
      const row = db.query("SELECT finished_threads FROM agent_sessions").get() as {
        finished_threads: string;
      };
      expect(JSON.parse(row.finished_threads)).toEqual([
        { id: "thread", humanChangeVersion: 4, kind: "biff" },
      ]);
    } finally {
      db.close();
    }
  });

  test("the human-change-version upgrade renames a saved snapshot's review key", () => {
    // Given a version-52 database
    const db = new Database(":memory:");
    try {
      createSchema(db);
      migrate(
        db,
        schemaMigrations.filter((migration) => migration.version < 53),
      );
      // And a snapshot saved with its review key under `progressScope`
      db.query(
        "INSERT INTO review_snapshots (id,digest,working_copy_id,captured_at,snapshot_json) VALUES ('snapshot','old','ws1','today',?)",
      ).run(JSON.stringify({ patch: "diff", progressScope: "key" }));

      // When the human-change-version migration runs, before migration 54 deletes unreferenced snapshots
      migrate(
        db,
        schemaMigrations.filter((migration) => migration.version < 54),
      );

      // Then the snapshot names it `reviewKey`
      expect(db.query("SELECT snapshot_json FROM review_snapshots").get()).toEqual({
        snapshot_json: JSON.stringify({ patch: "diff", reviewKey: "key" }),
      });
    } finally {
      db.close();
    }
  });

  test("the unreferenced-snapshot upgrade keeps only snapshots that agent sessions reference", () => {
    // Given a version-53 database
    const db = new Database(":memory:");
    try {
      createSchema(db);
      migrate(
        db,
        schemaMigrations.filter((migration) => migration.version < 54),
      );
      // And a snapshot that an agent session references
      db.exec(`INSERT INTO review_snapshots (id,digest,working_copy_id,captured_at,snapshot_json)
          VALUES ('referenced','a','ws1','2026-10-28T00:00:00Z','{}');
        INSERT INTO agent_sessions (id,working_copy_id,agent_session,snapshot_id,review_id,
          finished_human_change_version,acknowledged,updated_at,finished)
          VALUES ('session','ws1','conversation','referenced','review',0,0,'2026-10-28T00:00:00Z',0);`);
      // And 150 unreferenced snapshots, more than one batch of 100
      for (let i = 0; i < 150; i++)
        db.query(
          "INSERT INTO review_snapshots (id,digest,working_copy_id,captured_at,snapshot_json) VALUES (?,?,'ws1','2026-10-28T00:00:00Z','{}')",
        ).run(`orphan-${i}`, `digest-${i}`);

      // When the unreferenced-snapshot migration runs
      migrate(db);

      // Then only the referenced snapshot remains
      expect(db.query("SELECT id FROM review_snapshots").all()).toEqual([{ id: "referenced" }]);
    } finally {
      db.close();
    }
  });

  test("the Git working-tree upgrade copies an agent session's file stamps", () => {
    // Given a version-54 database
    const db = new Database(":memory:");
    try {
      createSchema(db);
      migrate(
        db,
        schemaMigrations.filter((migration) => migration.version < 55),
      );
      // And a registered Git working copy
      db.exec("INSERT INTO working_copies (id,name,path) VALUES ('ws1','Project','/project')");
      // And an agent session whose snapshot shows its live working tree
      const workingTree = { branch: "main", index: null, files: {} };
      db.query(
        `INSERT INTO review_snapshots (id,digest,working_copy_id,captured_at,snapshot_json)
          VALUES ('snapshot','a','ws1','2026-12-06T00:00:00Z',?)`,
      ).run(JSON.stringify({ selected: { commit_id: "worktree:abc" }, workingTree }));
      db.exec(`INSERT INTO agent_sessions (id,working_copy_id,agent_session,snapshot_id,review_id,
          finished_human_change_version,acknowledged,updated_at,finished)
          VALUES ('session','ws1','conversation','snapshot','review',0,0,'2026-12-06T00:00:00Z',0)`);

      // When the Git working-tree migration runs
      migrate(db);

      // Then the session's stamps are saved under its `worktree:` version
      expect(
        db.query("SELECT working_copy_id,version,working_tree_json FROM git_working_trees").all(),
      ).toEqual([
        {
          working_copy_id: "ws1",
          version: "worktree:abc",
          working_tree_json: JSON.stringify(workingTree),
        },
      ]);
    } finally {
      db.close();
    }
  });

  test("the overview upgrade keeps a PR's saved overview under its new name", () => {
    // Given a version-55 database
    const db = new Database(":memory:");
    try {
      createSchema(db);
      migrate(
        db,
        schemaMigrations.filter((migration) => migration.version < 56),
      );
      // And a PR whose overview Biff saved
      db.exec(`INSERT INTO repositories (id) VALUES ('acme/app');
        INSERT INTO prs (id,number,title,url,repository,author,is_draft,updated_at,metadata_json,metadata_refreshed_at_ms)
        VALUES ('acme/app/12',12,'Saved','','acme/app','author',0,'','{"title":"Saved"}',1000)`);

      // When the overview migration runs
      migrate(db);

      // Then the saved overview and its refresh time keep their values
      expect(db.query("SELECT overview_json,overview_refreshed_at_ms FROM prs").all()).toEqual([
        { overview_json: '{"title":"Saved"}', overview_refreshed_at_ms: 1000 },
      ]);
    } finally {
      db.close();
    }
  });

  test("the lifecycle upgrade moves a merged PR's state and closure time to prs", () => {
    // Given a version-57 database
    const db = new Database(":memory:");
    try {
      createSchema(db);
      migrate(
        db,
        schemaMigrations.filter((migration) => migration.version < 58),
      );
      // And a PR the inbox saw merge, whose closure time was GitHub's merge time
      db.exec(`INSERT INTO repositories (id) VALUES ('acme/app');
        INSERT INTO prs (id,number,title,url,repository,author,is_draft,updated_at)
        VALUES ('acme/app/12',12,'Saved','','acme/app','author',0,'');
        INSERT INTO inbox_tracked_prs (id,view,state,closed_at_ms) VALUES ('acme/app/12','requested','MERGED',1000)`);

      // When the lifecycle migration runs
      migrate(db);

      // Then the PR keeps its state, and its closure time is also its merge time
      expect(db.query("SELECT state,closed_at_ms,merged_at_ms FROM prs").all()).toEqual([
        { state: "MERGED", closed_at_ms: 1000, merged_at_ms: 1000 },
      ]);
    } finally {
      db.close();
    }
  });

  test("an approved replacement stays approved when its paragraphs split", async () => {
    // Given a cached PR with one approved replacement and no final newline
    const db = storage.db;
    const text =
      "-a\n-b\n-c\n-d\n-e\n+first\n+  \n+second\n+\n+third\n\\ No newline at end of file\n";
    db.exec(`DELETE FROM schema_migrations WHERE version=60;
      INSERT INTO reviews (id,pr_reconciled_head,pr_reconciled_base) VALUES ('review','head','base');
      INSERT INTO logical_hunks (id,review_id,path,hash,old_line,new_line,duplicate,pr_head,diff_text,reviewed_head,reviewed_at,since_review)
        VALUES ('original','review','README.md','old',10,10,0,'head','${text}','head','2026-11-01','existing');
      INSERT INTO logical_hunk_observations (logical_hunk_id,comparison_head_sha,comparison_base_sha,old_line,new_line)
        VALUES ('original','head','base',10,10)`);
    // When Biff upgrades the saved hunk and opens the same patch
    migrate(db);
    const files = parsePatch(
      `diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -10,5 +10,5 @@\n${text}`,
    );
    const hunks = await identifyHunks(files);
    const texts = captureHunkTexts(files, hunks);
    // Then each approved hunk matches the viewer's text, hash, and position
    expect(
      db
        .query(`SELECT h.hash,h.diff_text AS diffText,o.old_line AS oldLine,o.new_line AS newLine
      FROM logical_hunks h JOIN logical_hunk_observations o ON o.logical_hunk_id=h.id
      WHERE h.reviewed_head='head' AND h.since_review='existing' AND h.pr_head='head'
      ORDER BY o.new_line`)
        .all(),
    ).toEqual(hunks.map((hunk) => ({ hash: hunk.hash, ...texts.get(hunk) })));
  });

  test("splitting a replacement does not approve an identical paragraph elsewhere", () => {
    // Given two replacements in one file that end with the same paragraph
    const db = storage.db;
    db.exec(`DELETE FROM schema_migrations WHERE version=60;
      INSERT INTO reviews (id) VALUES ('review');
      INSERT INTO logical_hunks (id,review_id,path,hash,old_line,new_line,duplicate,diff_text) VALUES
        ('a','review','file.ts','a',1,1,0,'-old\n+one\n+\n+end\n'),
        ('b','review','file.ts','b',5,7,0,'-old\n+two\n+\n+end\n')`);
    // And I approved only the first replacement
    db.exec("UPDATE logical_hunks SET reviewed_head='head',reviewed_at='2026-11-01' WHERE id='a'");
    // When Biff splits the saved replacements
    migrate(db);
    // Then Biff marks both copies as duplicates and keeps the approval on the first
    expect(
      db
        .query(
          "SELECT new_line,duplicate,reviewed_head FROM logical_hunks WHERE diff_text='+end\n' ORDER BY new_line",
        )
        .all(),
    ).toEqual([
      { new_line: 3, duplicate: 1, reviewed_head: "head" },
      { new_line: 9, duplicate: 1, reviewed_head: null },
    ]);
  });

  test("comments stay on their original lines when a replacement splits", () => {
    // Given a replacement that adds three paragraphs starting at line 10
    const db = storage.db;
    db.exec(`DELETE FROM schema_migrations WHERE version=60;
      INSERT INTO reviews (id) VALUES ('review');
      INSERT INTO logical_hunks (id,review_id,path,hash,old_line,new_line,duplicate,diff_text)
        VALUES ('original','review','file.ts','old',8,10,0,'-old\n+one\n+\n+two\n+\n+three\n+four\n')`);
    // And a comment on line 15, the second line of the last paragraph
    db.exec(`INSERT INTO review_threads (id,review_id,resolved,human_change_version) VALUES ('thread','review',0,0);
      INSERT INTO thread_anchors (thread_id,hunk_id,path,side,line,end_line,commit_id,excerpt,line_offset,hunk_old_line,hunk_new_line)
        VALUES ('thread','original','file.ts','RIGHT',15,15,'head','four',5,8,10)`);
    // When the upgrade splits the replacement
    migrate(db);
    // Then the comment still points to line 15, now one line into the hunk starting at 14
    expect(
      db
        .query(`SELECT h.diff_text,a.line,a.line_offset,a.hunk_old_line,a.hunk_new_line
      FROM thread_anchors a JOIN logical_hunks h ON h.id=a.hunk_id`)
        .get(),
    ).toEqual({
      diff_text: "+three\n+four\n",
      line: 15,
      line_offset: 1,
      hunk_old_line: 9,
      hunk_new_line: 14,
    });
  });

  test("a missing newline after trailing spaces does not create another hunk", () => {
    // Given a replacement that ends with a blank line and two spaces
    const db = storage.db;
    db.exec(`DELETE FROM schema_migrations WHERE version=60;
      INSERT INTO reviews (id) VALUES ('review');
      INSERT INTO logical_hunks (id,review_id,path,hash,old_line,new_line,duplicate,diff_text)
        VALUES ('original','review','file.ts','old',1,1,0,'-old\n+one\n+\n+  \n\\ No newline at end of file\n')`);
    // When Biff upgrades the saved hunk
    migrate(db);
    // Then the trailing whitespace stays in the original hunk
    expect(db.query("SELECT id FROM logical_hunks").all()).toEqual([{ id: "original" }]);
  });

  test("split additions retain their approval and observed positions", async () => {
    // Given an approved addition after line 10
    const db = storage.db;
    const text = "+setup();\n".repeat(12) + "+// Fetch\n" + "+load();\n".repeat(12);
    db.exec(`DELETE FROM schema_migrations WHERE version=61;
      INSERT INTO reviews (id) VALUES ('review');
      INSERT INTO logical_hunks (id,review_id,path,hash,old_line,new_line,duplicate,diff_text,reviewed_head,reviewed_at)
        VALUES ('original','review','view.tsx','old',11,11,0,'${text}','head','2026-11-01');
      INSERT INTO logical_hunk_observations (logical_hunk_id,comparison_head_sha,comparison_base_sha,old_line,new_line)
        VALUES ('original','head','base',10,11)`);
    // When Biff upgrades the database and opens the same patch
    migrate(db);
    const files = parsePatch(
      `--- a/view.tsx\n+++ b/view.tsx\n@@ -10,1 +10,26 @@\n context\n${text}`,
    );
    const hunks = await identifyHunks(files);
    const texts = captureHunkTexts(files, hunks);
    // Then the approved hunks match the viewer, including the insertion after line 10
    expect(
      db
        .query(`SELECT h.hash,h.diff_text AS diffText,o.old_line AS oldLine,o.new_line AS newLine
        FROM logical_hunks h JOIN logical_hunk_observations o ON o.logical_hunk_id=h.id
        WHERE h.reviewed_head='head' ORDER BY o.new_line`)
        .all(),
    ).toEqual(hunks.map((hunk) => ({ hash: hunk.hash, ...texts.get(hunk) })));
  });

  test("a comment on deleted code follows its new review stop", () => {
    // Given a comment on the first line after a deleted section heading
    const db = storage.db;
    const text = "-setup();\n".repeat(12) + "-// Fetch\n" + "-load();\n".repeat(12);
    db.exec(`DELETE FROM schema_migrations WHERE version=61;
      INSERT INTO reviews (id) VALUES ('review');
      INSERT INTO logical_hunks (id,review_id,path,hash,old_line,new_line,duplicate,diff_text)
        VALUES ('original','review','file.ts','old',1,1,0,'${text}');
      INSERT INTO review_threads (id,review_id,resolved,human_change_version) VALUES ('thread','review',0,0);
      INSERT INTO thread_anchors (thread_id,hunk_id,path,side,line,end_line,commit_id,excerpt,line_offset,hunk_old_line,hunk_new_line)
        VALUES ('thread','original','file.ts','LEFT',14,14,'head','load();',13,1,1)`);
    // When Biff splits the deletion
    migrate(db);
    // Then the comment points one line into the new hunk and the right side stays put
    expect(
      db
        .query(`SELECT h.old_line,h.new_line,a.line_offset,a.hunk_old_line,a.hunk_new_line
      FROM thread_anchors a JOIN logical_hunks h ON h.id=a.hunk_id`)
        .get(),
    ).toEqual({
      old_line: 13,
      new_line: 1,
      line_offset: 1,
      hunk_old_line: 13,
      hunk_new_line: 1,
    });
  });

  test("splitting a PR hunk invalidates the cached comparison", () => {
    // Given a cached comparison where imports and code shared a reviewable hunk
    const db = storage.db;
    const review = newReviewId();
    const text = '+import "setup";\n'.repeat(5) + "+// Configure\n" + "+configure();\n".repeat(19);
    db.exec(`DELETE FROM schema_migrations WHERE version=61;
      INSERT INTO reviews (id,pr_reconciled_head,pr_reconciled_base) VALUES ('${review}','head','base');
      INSERT INTO logical_hunks (id,review_id,path,hash,old_line,new_line,duplicate,pr_head,diff_text)
        VALUES ('original','${review}','file.ts','old',0,1,0,'head','${text}')`);
    // When the migration separates the imports from the code
    migrate(db);
    // Then Biff needs another comparison for the same head and base
    expect(needsPrComparison(storage, review, "head", "base")).toBe(true);
  });

  test("approved JSDoc replacements keep their approval on each paragraph", () => {
    // Given a saved replacement inside a long JSDoc
    const db = storage.db;
    const intro = "- * Old description.\n" + "+ * Summary.\n".repeat(11) + "+ *\n";
    const example = "+ * Example.\n".repeat(13);
    // And the reviewer approved it before migration 62
    db.exec(`DELETE FROM schema_migrations WHERE version=62;
      INSERT INTO reviews (id) VALUES ('review');
      INSERT INTO logical_hunks (id,review_id,path,hash,old_line,new_line,duplicate,diff_text,reviewed_head,reviewed_at)
        VALUES ('original','review','file.ts','old',24,51,0,'${intro + example}','head','2026-12-18')`);
    // When Biff upgrades the existing review
    migrate(db);
    // Then both paragraphs are approved and only the first contains the old text
    expect(
      db
        .query(`SELECT old_line,new_line,diff_text FROM logical_hunks
      WHERE reviewed_head='head' ORDER BY new_line`)
        .all(),
    ).toEqual([
      { old_line: 24, new_line: 51, diff_text: intro },
      { old_line: 25, new_line: 63, diff_text: example },
    ]);
  });

  test("a JSDoc and its declaration keep their shared approval after splitting", () => {
    // Given a reviewer approved the comment and declaration together
    const db = storage.db;
    db.exec(`DELETE FROM schema_migrations WHERE version=65;
      INSERT INTO reviews (id) VALUES ('review');
      INSERT INTO logical_hunks (id,review_id,path,hash,old_line,new_line,duplicate,diff_text,reviewed_head,reviewed_at)
        VALUES ('original','review','file.ts','old',0,1,0,'+/**\n+ * Run once.\n+ */\n+function run() {}\n','head','2026-12-18')`);
    // When Biff upgrades the review
    migrate(db);
    // Then both hunks remain approved at their original positions
    expect(
      db
        .query(
          "SELECT new_line,diff_text FROM logical_hunks WHERE reviewed_head='head' ORDER BY new_line",
        )
        .all(),
    ).toEqual([
      { new_line: 1, diff_text: "+/**\n+ * Run once.\n+ */\n" },
      { new_line: 4, diff_text: "+function run() {}\n" },
    ]);
  });

  test("short JSDoc paragraphs inherit approvals saved by the preview", () => {
    // Given two short paragraphs that shared an approval at version 62
    const db = storage.db;
    db.exec(`DELETE FROM schema_migrations WHERE version=63;
      INSERT INTO reviews (id) VALUES ('review');
      INSERT INTO logical_hunks (id,review_id,path,hash,old_line,new_line,duplicate,diff_text,reviewed_head,reviewed_at)
        VALUES ('original','review','file.ts','old',0,51,0,'+ * Summary.\n+ *\n+ * Example.\n','head','2026-12-18')`);
    // When Biff upgrades the review
    migrate(db);
    // Then both paragraphs remain approved at their original positions
    expect(
      db
        .query(`SELECT new_line,diff_text FROM logical_hunks
      WHERE reviewed_head='head' ORDER BY new_line`)
        .all(),
    ).toEqual([
      { new_line: 51, diff_text: "+ * Summary.\n+ *\n" },
      { new_line: 53, diff_text: "+ * Example.\n" },
    ]);
  });
});

/**
 * A database as version 35 left it, with one review named `collaboration/session`.
 *
 * Its thread carries a stamp of 5 from a session's own numbering, above its discussion version of 3.
 */
function version35Database(): Database {
  const db = new Database(":memory:");
  createSchema(db);
  migrate(
    db,
    schemaMigrations.filter((migration) => migration.version < 52),
  );
  db.exec(`CREATE TABLE agent_session_threads (id INTEGER PRIMARY KEY);
    CREATE TABLE agent_session_messages (id INTEGER PRIMARY KEY);
    ALTER TABLE reviews DROP COLUMN human_sequence;
    ALTER TABLE agent_sessions RENAME COLUMN finished_human_sequence TO human_sequence;
    ALTER TABLE agent_sessions ADD COLUMN sequence INTEGER NOT NULL DEFAULT 0;
    DELETE FROM schema_migrations WHERE version=36;`);
  const id = "a".repeat(64) as ReviewId;
  insertReviewIfMissing(db, "collaboration/session", id);
  db.query("UPDATE reviews SET discussion_version=3 WHERE id=?").run(id);
  db.query(
    "INSERT INTO review_threads (id,review_id,resolved,human_sequence) VALUES ('thread',?,0,5)",
  ).run(id);
  return db;
}

/** Exercise the real upgrade against deliberately seeded pre-upgrade data. */
function rerunIndentationMigration(db: Database): void {
  db.exec("DELETE FROM schema_migrations WHERE version=31");
  migrate(db);
}

/** Reproduce the pre-upgrade hash without normalizing any characters. */
function legacyHash(deleted: string[], added: string[]): string {
  return createHash("sha256")
    .update(JSON.stringify([deleted, added]))
    .digest("hex");
}

/** Keep the changed-line grouping constant while varying indentation. */
function migrationPatch(indent: string): string {
  return `diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-${indent}before();\n+${indent}after();\n`;
}
