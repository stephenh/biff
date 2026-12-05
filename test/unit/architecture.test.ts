import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { Storage } from "../../src/server/database/storage";

/**
 * Each table's owning module.
 *
 * Only the owner may INSERT, UPDATE or DELETE its tables. SQL lives only in owners and
 * `src/server/database/`. An owner may read other owners' tables, such as joining them to
 * return its own rows. Some owners don't exist yet: `threadStore.ts` will take the thread SQL
 * from `discussionThreads.ts` and `prActivity.ts`, and `hunkStore.ts` grows out of
 * `logicalHunks.ts`. Until then, the allowlist below holds that SQL.
 */
const owners: Record<string, string> = {
  reviews: "src/server/reviews/reviewStore.ts",
  review_aliases: "src/server/reviews/reviewStore.ts",
  local_reviews: "src/server/reviews/reviewStore.ts",
  review_commits: "src/server/reviews/reviewStore.ts",
  review_changes: "src/server/reviews/reviewStore.ts",
  review_snapshots: "src/server/reviews/reviewSnapshots.ts",
  workspaces: "src/server/workspaces/workspaceStore.ts",
  review_threads: "src/server/discussions/threadStore.ts",
  review_messages: "src/server/discussions/threadStore.ts",
  thread_anchors: "src/server/discussions/anchorStore.ts",
  thread_attachments: "src/server/discussions/anchorStore.ts",
  thread_attachment_heads: "src/server/discussions/anchorStore.ts",
  review_draft_state: "src/server/discussions/draftStore.ts",
  review_draft_receipts: "src/server/discussions/draftStore.ts",
  review_comment_reads: "src/server/discussions/commentReadStore.ts",
  logical_hunks: "src/server/progress/hunkStore.ts",
  logical_hunk_observations: "src/server/progress/hunkStore.ts",
  review_active_time: "src/server/progress/activeTime.ts",
  prs: "src/server/pullRequests/pullRequestStore.ts",
  pr_reviews: "src/server/pullRequests/pullRequestStore.ts",
  repositories: "src/server/pullRequests/repositoryUserStore.ts",
  repository_users: "src/server/pullRequests/repositoryUserStore.ts",
  inbox_queues: "src/server/inbox/inboxStore.ts",
  inbox_queue_prs: "src/server/inbox/inboxStore.ts",
  inbox_tracked_prs: "src/server/inbox/inboxStore.ts",
  inbox_preferences: "src/server/inbox/inboxStore.ts",
  pr_user_state: "src/server/inbox/inboxStore.ts",
  agent_sessions: "src/server/agentSessions/agentSessions.ts",
  symbol_indexes: "src/server/symbols/symbolIndexes.ts",
  schema_migrations: "src/server/database/migrations.ts",
};

/**
 * Today's SQL outside its owner, by file. Delete a table from a list when its file stops touching it.
 *
 * `write` lists tables the file inserts, updates or deletes; `read` lists tables a non-owner only reads.
 */
const allowedSql: Record<string, Partial<Record<SqlKind, string[]>>> = {
  "src/server/discussions/discussionThreads.ts": {
    write: ["review_messages", "review_threads", "thread_anchors", "thread_attachments"],
    read: ["logical_hunks"],
  },
  "src/server/discussions/prDraftRouter.ts": { read: ["prs"] },
  "src/server/discussions/reviewDrafts.ts": { read: ["review_threads", "thread_attachment_heads"] },
  "src/server/discussions/threadSync.ts": {
    write: ["thread_attachment_heads"],
    read: ["logical_hunks", "pr_user_state"],
  },
  "src/server/github/github.ts": { write: ["prs"] },
  "src/server/inbox/inbox.ts": {
    write: [
      "inbox_preferences",
      "inbox_queue_prs",
      "inbox_queues",
      "inbox_tracked_prs",
      "pr_user_state",
      "prs",
    ],
  },
  "src/server/inbox/reviewChanges.ts": { write: ["logical_hunks", "pr_reviews", "pr_user_state"] },
  "src/server/progress/followUps.ts": {
    write: ["logical_hunks", "review_threads", "thread_anchors"],
    read: ["review_messages", "thread_attachments"],
  },
  "src/server/progress/hunkHistory.ts": { write: ["logical_hunk_observations", "logical_hunks"] },
  "src/server/progress/logicalHunks.ts": {
    write: ["logical_hunk_observations", "logical_hunks", "thread_anchors"],
    read: ["pr_user_state"],
  },
  "src/server/progress/sinceReview.ts": { write: ["logical_hunks", "pr_reviews"] },
  "src/server/pullRequests/prActivity.ts": {
    write: [
      "pr_reviews",
      "prs",
      "repositories",
      "review_messages",
      "review_threads",
      "thread_anchors",
    ],
    read: ["pr_user_state", "thread_attachments"],
  },
  "src/server/pullRequests/pullRequestReads.ts": { write: ["prs"] },
  "src/server/pullRequests/repositoryUsers.ts": { write: ["repositories", "repository_users"] },
  "src/server/workspaces/workspaces.ts": { write: ["workspaces"] },
};

/** Today's imports across the client, server and shared boundaries. Delete entries as they go. */
const allowedImports: ImportSite[] = [];

const root = normalize(join(import.meta.dir, "../.."));

describe("architecture", () => {
  test("every table has an owner", () => {
    // Given a database with every migration applied
    const storage = new Storage(":memory:");
    // When we list its tables
    const tables = storage.db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
      )
      .all()
      .map((row) => row.name);
    storage.db.close();
    // Then the ownership map names exactly those tables
    expect(tables.sort()).toEqual(Object.keys(owners).sort());
  });

  test("only a table's owner writes it, and SQL lives only in owners and database/", () => {
    // Given the allowlisted SQL sites
    const allowed = allowedSqlSites().map(describeSql);
    // When we find SQL outside the tables' owners
    const found = sqlSites().map(describeSql);
    // Then nothing appears beyond the allowlist
    expect(found.filter((site) => !allowed.includes(site))).toEqual([]);
  });

  test("every allowlisted SQL site still occurs", () => {
    // Given the allowlisted SQL sites
    const allowed = allowedSqlSites().map(describeSql);
    // When we find SQL outside the tables' owners
    const found = sqlSites().map(describeSql);
    // Then every allowlist entry is still real, so the list can only shrink
    expect(allowed.filter((site) => !found.includes(site)).map(stale)).toEqual([]);
  });

  test("every function a store exports starts with the kind of SQL it runs", () => {
    // Given every function that a `*Store.ts` module exports
    const exported = sourceFiles("src/server")
      .filter((file) => file.endsWith("Store.ts"))
      .flatMap((file) =>
        [...readFileSync(join(root, file), "utf8").matchAll(/^export function (\w+)/gm)].map(
          (match) => `${file} exports ${match[1]}`,
        ),
      );
    // When we check each name's prefix
    const misnamed = exported.filter(
      (site) => !/ exports (query|insert|update|upsert|delete|store)[A-Z]/.test(site),
    );
    // Then every name says whether it reads, inserts, updates, upserts, deletes or does several
    expect(misnamed).toEqual([]);
  });

  test("the client imports only types from the server, and shared imports neither", () => {
    // Given the allowlisted imports
    const allowed = allowedImports.map(describeImport);
    // When we find imports that cross the boundaries
    const found = importSites().map(describeImport);
    // Then nothing appears beyond the allowlist
    expect(found.filter((site) => !allowed.includes(site))).toEqual([]);
  });

  test("every allowlisted import still occurs", () => {
    // Given the allowlisted imports
    const allowed = allowedImports.map(describeImport);
    // When we find imports that cross the boundaries
    const found = importSites().map(describeImport);
    // Then every allowlist entry is still real, so the list can only shrink
    expect(allowed.filter((site) => !found.includes(site)).map(stale)).toEqual([]);
  });
});

/** `write` changes rows, `read` only reads them, and `ddl` changes the schema. */
type SqlKind = "write" | "read" | "ddl";

/** A file that touches a table outside the ownership rules. For `ddl`, `table` is the created or dropped name. */
interface SqlSite {
  file: string;
  table: string;
  kind: SqlKind;
}

/** A file that imports across a boundary, naming the import target without its extension. */
interface ImportSite {
  file: string;
  imports: string;
}

/**
 * Finds each file and table pair that breaks the ownership rules.
 *
 * SQL keywords are uppercase throughout `src/server`, so matching them case-sensitively skips
 * English words such as "from" and "update". Only known table names count, which skips CTE names,
 * subqueries and the tables that migrations drop. Files in `src/server/database/` are exempt.
 * I.e. `UPDATE prs SET ...` in `inbox/inbox.ts` gives `{ file: "src/server/inbox/inbox.ts",
 * table: "prs", kind: "write" }`, because `pullRequests/pullRequestStore.ts` owns `prs`.
 */
function sqlSites(): SqlSite[] {
  const ownerFiles = new Set(Object.values(owners));
  const sites = new Map<string, SqlSite>();
  for (const file of sourceFiles("src/server")) {
    if (file.startsWith("src/server/database/")) continue;
    const text = readFileSync(join(root, file), "utf8");

    // A write to another module's table breaks the rules, even from an owner.
    for (const table of matchTables(text, writes)) {
      if (owners[table] !== file) add({ file, table, kind: "write" });
    }
    // A read is fine in any owner, because owners may join other owners' tables.
    if (!ownerFiles.has(file)) {
      for (const table of matchTables(text, reads)) add({ file, table, kind: "read" });
    }
    // Schema changes belong in database/migrations.ts.
    for (const match of text.matchAll(ddl)) add({ file, table: match[1]!, kind: "ddl" });
  }
  return [...sites.values()];

  /** Keeps one site per file and table. `reads` also matches `DELETE FROM t`, so a write wins. */
  function add(site: SqlSite): void {
    const key = `${site.file} ${site.table}`;
    if (sites.get(key)?.kind === "write") return;
    sites.set(key, site);
  }
}

/** `INSERT INTO t`, `INSERT OR REPLACE INTO t`, `UPDATE t SET` and `DELETE FROM t`. */
const writes = /\b(?:INSERT\s+(?:OR\s+[A-Z]+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+([a-z_]+)\b/g;
/** `FROM t` and `JOIN t`. */
const reads = /\b(?:FROM|JOIN)\s+([a-z_]+)\b/g;
/** `CREATE TABLE t`, `CREATE UNIQUE INDEX i`, `ALTER TABLE t`, `DROP TRIGGER t`, and so on. */
const ddl =
  /\b(?:CREATE|ALTER|DROP)\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|TRIGGER|VIEW)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?([a-z_]+)/g;

/** Returns the known tables that `pattern` names in `text`. */
function matchTables(text: string, pattern: RegExp): string[] {
  const tables = [...text.matchAll(pattern)].map((match) => match[1]!);
  return [...new Set(tables)].filter((table) => table in owners);
}

/** Flattens the by-file allowlist into one site per file, kind and table. */
function allowedSqlSites(): SqlSite[] {
  return Object.entries(allowedSql).flatMap(([file, kinds]) =>
    Object.entries(kinds).flatMap(([kind, tables]) =>
      tables.map((table) => ({ file, table, kind: kind as SqlKind })),
    ),
  );
}

/**
 * Finds imports from the client into the server, and from shared into either.
 *
 * Only `import type` and `export type` are erased under `verbatimModuleSyntax`. An inline
 * `import { type X }` still loads the module at runtime, so it counts as a runtime import.
 * Shared code may import neither, not even types, because it has to stand on its own.
 */
function importSites(): ImportSite[] {
  const sites: ImportSite[] = [];
  for (const file of [...sourceFiles("src/client"), ...sourceFiles("src/shared")]) {
    const text = readFileSync(join(root, file), "utf8");
    for (const match of text.matchAll(imports)) {
      // Group 1 is `type ` on a static import; group 2 or 3 is the path.
      const typeOnly = match[1] !== undefined;
      const specifier = match[2] ?? match[3]!;
      if (!specifier.startsWith(".")) continue;
      const target = normalize(join(dirname(file), specifier)).replace(/\.tsx?$/, "");

      // Shared imports nothing from either side; the client may import server types.
      const crosses = file.startsWith("src/shared/")
        ? target.startsWith("src/client/") || target.startsWith("src/server/")
        : target.startsWith("src/server/") && !typeOnly;
      if (crosses) sites.push({ file, imports: target });
    }
  }
  return sites;
}

/** A static `import ... from "x"` or `export ... from "x"`, a side-effect `import "x"`, or a dynamic `import("x")`. */
const imports =
  /^\s*(?:import|export)\s+(type\s+)?(?:[^;"']*?\bfrom\s+)?["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/gm;

/** Lists the TypeScript files under `dir`, relative to the repository root. */
function sourceFiles(dir: string): string[] {
  return readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
    .filter((path) => /\.tsx?$/.test(path))
    .map((path) => `${dir}/${path}`)
    .sort();
}

/** Names the file, the table and its owner, so a failure says what to move where. */
function describeSql(site: SqlSite): string {
  if (site.kind === "ddl") {
    return `${site.file} changes the schema of ${site.table}; only src/server/database/ may`;
  }
  const verb = site.kind === "write" ? "writes" : "reads";
  return `${site.file} ${verb} ${site.table}, which ${owners[site.table]} owns`;
}

/** Names the importing file and its target. */
function describeImport(site: ImportSite): string {
  return site.file.startsWith("src/shared/")
    ? `${site.file} imports ${site.imports}; src/shared imports nothing from the client or server`
    : `${site.file} imports ${site.imports} at runtime; the client imports only types from the server`;
}

/** Explains an allowlist entry that no longer matches the code. */
function stale(site: string): string {
  return `allowlisted but not found, so delete its entry: ${site}`;
}
