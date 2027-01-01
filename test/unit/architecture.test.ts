import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { Storage } from "../../src/server/database/storage";

const root = normalize(join(import.meta.dir, "../.."));
const owners = tableOwners();
const serverFiles = sourceFiles("src/server");
const routers = serverFiles.filter((file) => file.endsWith("Router.ts"));
const stores = serverFiles.filter(
  (file) => file.startsWith("src/server/stores/") || file.endsWith("Store.ts"),
);

describe("architecture", () => {
  test("each application table has exactly one store and every store has a table", () => {
    // Given the migrated schema, database/ owns the migration log
    // When we list the expected stores, keep duplicates so two tables cannot share a store
    const expected = Object.values(owners).filter((file) => file.endsWith("Store.ts"));
    // Then the server has exactly those files
    expect(stores).toEqual(expected.sort());
  });

  test.each([
    ["repositories", "repositoryStore.ts"],
    ["working_copies", "workingCopyStore.ts"],
    ["symbol_indexes", "symbolIndexStore.ts"],
    ["review_aliases", "reviewAliasStore.ts"],
    ["pr_user_state", "prUserStateStore.ts"],
  ])("names the store for %s after the singular noun", (table, filename) => {
    // Given a table with an irregular plural or a singular name
    // When we derive its owner's path
    const path = storePath(table);
    // Then the filename uses the singular noun in lower camel case
    expect(path).toEqual(`src/server/stores/${filename}`);
  });

  test("only a table's owner writes it, and SQL lives only in owners and database/", () => {
    // Given every server file
    // When we find SQL outside the tables' owners
    const found = sqlSites().map(describeSql);
    // Then there is none
    expect(found).toEqual([]);
  });

  test("every function a store exports starts with the kind of SQL it runs", () => {
    // Given every function that a `*Store.ts` module exports
    const exported = stores.flatMap((file) =>
      [
        ...readFileSync(join(root, file), "utf8").matchAll(
          /^\s*export\s+(?:async\s+)?function\s+(\w+)/gm,
        ),
      ].map((match) => `${file} exports ${match[1]}`),
    );
    // When we check each name's prefix
    const misnamed = exported.filter(
      (site) => !/ exports (query|insert|update|upsert|delete|store)[A-Z]/.test(site),
    );
    // Then every name says whether it reads, inserts, updates, upserts, deletes or does several
    expect(misnamed).toEqual([]);
  });

  test("routers leave SQLite transactions to feature modules", () => {
    // Given the server's feature routers
    // When we look for calls to SQLite's transaction method
    const found = routers.filter((file) =>
      /\.\s*transaction\s*\(/.test(readFileSync(join(root, file), "utf8")),
    );
    // Then each router leaves the transaction to its feature
    expect(found).toEqual([]);
  });

  test("client, shared, GitHub, router and store imports respect their boundaries", () => {
    // Given the files on each side of the boundaries
    // When we find imports that cross the boundaries
    const found = importSites().map(describeImport);
    // Then there are none
    expect(found).toEqual([]);
  });
});

/** Derive SQL ownership from the tables that remain after all migrations run. */
function tableOwners(): Record<string, string> {
  const storage = new Storage(":memory:");
  try {
    const tables = storage.db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*'",
      )
      .all();
    return Object.fromEntries(
      tables.map((row) => [
        row.name,
        row.name === "schema_migrations"
          ? "src/server/database/migrations.ts"
          : storePath(row.name),
      ]),
    );
  } finally {
    storage.db.close();
  }
}

/** Only the last word changes number. I.e. `inbox_queue_prs` becomes `inboxQueuePrStore.ts`. */
function storePath(table: string): string {
  const singular = table.replace(/ies$/, "y").replace(/(?<=alias|index)es$|s$/, "");
  const name = singular.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
  return `src/server/stores/${name}Store.ts`;
}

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
 * I.e. `UPDATE prs SET ...` in `prs/inbox/inbox.ts` gives `{ file: "src/server/prs/inbox/inbox.ts",
 * table: "prs", kind: "write" }`, because `stores/prStore.ts` owns `prs`.
 */
function sqlSites(): SqlSite[] {
  const ownerFiles = new Set(Object.values(owners));
  const sites = new Map<string, SqlSite>();
  for (const file of serverFiles) {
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

/**
 * Finds imports that cross the boundaries between the client, shared code, GitHub, stores and features.
 *
 * Only `import type` and `export type` are erased under `verbatimModuleSyntax`. An inline
 * `import { type X }` still loads the module at runtime, so it counts as a runtime import.
 */
function importSites(): ImportSite[] {
  const sites: ImportSite[] = [];
  const files = [
    ...sourceFiles("src/client"),
    ...sourceFiles("src/shared"),
    ...sourceFiles("src/server/github"),
    ...routers,
    ...stores.filter((file) => file.startsWith("src/server/stores/")),
  ];
  for (const file of files) {
    const text = readFileSync(join(root, file), "utf8");
    for (const match of text.matchAll(imports)) {
      // Group 1 is `type ` on a static import; group 2 or 3 is the path.
      const typeOnly = match[1] !== undefined;
      const specifier = match[2] ?? match[3]!;
      if (!specifier.startsWith(".")) continue;
      const target = normalize(join(dirname(file), specifier)).replace(/\.tsx?$/, "");

      const server = target.startsWith("src/server/");
      const shared = target.startsWith("src/shared/");
      let allowed: boolean;
      if (file.startsWith("src/server/stores/")) {
        // Features call stores. Even a type import in the other direction couples SQL to a use case.
        allowed =
          shared ||
          target.startsWith("src/server/database/") ||
          target.startsWith("src/server/stores/");
      } else if (file.startsWith("src/server/github/")) {
        // The caller supplies the command runner and saves GitHub's response.
        allowed =
          shared ||
          target.startsWith("src/server/github/") ||
          (typeOnly && target === "src/server/daemon/commands");
      } else if (routers.includes(file)) {
        allowed = !target.startsWith("src/server/stores/");
      } else if (file.startsWith("src/shared/")) {
        allowed = !target.startsWith("src/client/") && !server;
      } else {
        // The client needs the tRPC contract. Shared domain types belong in src/shared/.
        allowed =
          !server ||
          (target === "src/server/trpc/router" &&
            /^\s*import\s+type\s*\{\s*AppRouter(?:\s+as\s+\w+)?\s*,?\s*\}\s*from\b/.test(match[0]));
      }
      if (!allowed) sites.push({ file, imports: target });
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
  if (site.file.startsWith("src/server/stores/"))
    return `${site.file} imports ${site.imports}; stores may import only shared/, database/ and stores/`;
  if (site.file.startsWith("src/server/github/"))
    return `${site.file} imports ${site.imports}; github/ may import only shared/, github/ and types from daemon/commands`;
  if (routers.includes(site.file))
    return `${site.file} imports ${site.imports}; move the store call into the feature module`;
  return site.file.startsWith("src/shared/")
    ? `${site.file} imports ${site.imports}; src/shared imports nothing from the client or server`
    : `${site.file} imports ${site.imports}; the client may import only the AppRouter type from server/trpc/router`;
}
