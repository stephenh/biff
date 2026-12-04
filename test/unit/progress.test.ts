import { reviewIdFor } from "./reviewIds";
import { updateHunkApproval, hunkApprovals } from "../../server/logicalHunks";
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { isAutoReviewedFile, matchesChange } from "../../shared/progress";
import { identifyChanges, identifyFiles, isImportOnly } from "../../src/changeProgress";
import { findImportGroups } from "../../src/importGroups";
import { parseInput } from "../../src/patches";
import { GitHub } from "../../server/github";
import { Workspaces } from "../../server/workspaces";
import { Storage } from "../../server/storage";
import { createCaller } from "../../server/trpc/router";

describe("progress", () => {
  test("unique exact edits retain completion after unrelated lines shift", async () => {
    // Given a reviewed edit and the same edit moved down in the file
    const [saved] = await identifyChanges(parseInput(patch(1)));
    const [moved] = await identifyChanges(parseInput(patch(20)));
    // When their identities are compared
    const match = matchesChange(saved, moved);
    // Then coordinates do not invalidate a unique edit
    expect(match).toBe(true);
  });

  test("duplicate edits require matching old and new coordinates", async () => {
    // Given identical edits in two locations
    const blocks = await identifyChanges(
      parseInput(patch(1) + "@@ -20 +20 @@\n-before();\n+after();\n"),
    );
    // When the first completion is compared to the second occurrence
    const match = matchesChange(blocks[0], blocks[1]);
    // Then it cannot mark both occurrences completed
    expect(match).toBe(false);
  });

  test("a duplicate becoming unique remains position dependent", async () => {
    // Given a saved position-dependent mark
    const [saved] = await identifyChanges(parseInput(patch(1)));
    saved.duplicate = true;
    // And its remaining unique occurrence has moved
    const [moved] = await identifyChanges(parseInput(patch(20)));
    // When matching after another occurrence disappears
    const match = matchesChange(saved, moved);
    // Then the position-dependent record is not silently upgraded
    expect(match).toBe(false);
  });

  test("a unique edit becoming duplicated only matches its original coordinates", async () => {
    // Given a unique saved edit
    const [saved] = await identifyChanges(parseInput(patch(1)));
    // And a new occurrence of that edit appears elsewhere
    const [current] = await identifyChanges(parseInput(patch(20)));
    current.duplicate = true;
    // When the new duplicate is matched
    const match = matchesChange(saved, current);
    // Then completion does not spread to the new location
    expect(match).toBe(false);
  });

  test("changed text invalidates a saved completion", async () => {
    // Given an edit whose addition later changes
    const [saved] = await identifyChanges(parseInput(patch(1)));
    const [changed] = await identifyChanges(
      parseInput(patch(1).replace("after();", "different();")),
    );
    // When matching the revised edit
    const match = matchesChange(saved, changed);
    // Then it requires review again
    expect(match).toBe(false);
  });

  test("serialized approvals survive restarting the database without losing other marks", async () => {
    // Given durable storage and two distinct edits
    const directory = await mkdtemp("/tmp/opencode/biff-progress-");
    let storage = new Storage(`${directory}/biff.sqlite`);
    try {
      const [first] = await identifyChanges(parseInput(patch(1)));
      const [second] = await identifyChanges(
        parseInput(patch(1).replaceAll("file.ts", "second.ts")),
      );
      // When two tabs save concurrently and the server restarts
      await Promise.all([
        updateHunkApproval(storage, reviewIdFor(storage, "repo/1"), first, true, "head"),
        updateHunkApproval(storage, reviewIdFor(storage, "repo/1"), second, true, "head"),
      ]);
      await storage.close();
      storage = new Storage(`${directory}/biff.sqlite`);
      const restored = await hunkApprovals(storage, reviewIdFor(storage, "repo/1"));
      // Then both completions are durably present
      expect(restored.map((entry) => entry.path)).toEqual(["file.ts", "second.ts"]);
    } finally {
      await storage.close();
      await rm(directory, { recursive: true });
    }
  });

  test("the progress API persists and unmarks changes independently of GitHub", async () => {
    // Given the local progress API and an exact edit identity
    const directory = await mkdtemp("/tmp/opencode/biff-progress-api-");
    const storage = new Storage(`${directory}/biff.sqlite`);
    try {
      const caller = createCaller({
        services: {
          github: new GitHub(undefined, storage),
          workspaces: new Workspaces(storage),
          storage,
        },
      });
      const [identity] = await identifyChanges(parseInput(patch(1)));
      const pr = { repo: "example/project", number: 12 };
      await caller.review.saveApprovals({
        review: pr,
        head: "a".repeat(40),
        changes: [{ identity, reviewed: true }],
      });
      // When the same change is unmarked through the API
      await caller.review.saveApprovals({
        review: pr,
        head: "a".repeat(40),
        changes: [{ identity, reviewed: false }],
      });
      // Then a later read sees no completion
      expect(await caller.review.approvals({ review: pr })).toEqual([]);
    } finally {
      await storage.close();
      await rm(directory, { recursive: true });
    }
  });
  test.each([
    { workspace: "first", change: "k".repeat(32), expected: 1 },
    { workspace: "first", change: "z".repeat(32), expected: 0 },
    { workspace: "second", change: "k".repeat(32), expected: 0 },
  ])("JJ progress is scoped to $workspace / $change", async (scenario) => {
    // Given two registered workspaces and a completed edit on one JJ change
    const directory = await mkdtemp("/tmp/opencode/biff-jj-progress-");
    const storage = new Storage(`${directory}/biff.sqlite`);
    try {
      for (const id of ["first", "second"])
        storage.db
          .query("INSERT INTO workspaces VALUES (?, ?, ?)")
          .run(id, id, `${directory}/${id}`);
      const services = {
        github: new GitHub(undefined, storage),
        workspaces: new Workspaces(storage),
        storage,
      };
      const [identity] = await identifyChanges(parseInput(patch(1)));
      await createCaller({ services }).review.saveApprovals({
        review: { workspace: "first", id: "k".repeat(32) },
        head: "a".repeat(40),
        changes: [{ identity, reviewed: true }],
      });

      // When a new server instance loads progress without using the old commit ID
      const restarted = createCaller({ services: { ...services, storage } });
      const loaded = await restarted.review.approvals({
        review: { workspace: scenario.workspace, id: scenario.change },
      });

      // Then only the same workspace and stable JJ change retain completion
      expect(loaded).toHaveLength(scenario.expected);
    } finally {
      await storage.close();
      await rm(directory, { recursive: true });
    }
  });
  test("import-only edits are excluded from review progress", async () => {
    // Given an import replacement
    const files = parseInput(
      patch(1)
        .replace("before();", 'import Old from "old";')
        .replace("after();", 'import New from "new";'),
    );
    const [block] = await identifyChanges(files);

    // When classifying the block with the same metadata as import folding
    const excluded = isImportOnly(block, findImportGroups(files[0]));

    // Then it does not contribute to progress
    expect(excluded).toBe(true);
  });

  test("mixed import and business edits still contribute to review progress", async () => {
    // Given imports adjacent to changed business code in one block
    const files = parseInput(
      'diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1,2 +1,2 @@\n-import Old from "old";\n-const value = 1;\n+import New from "new";\n+const value = 2;\n',
    );
    const [block] = await identifyChanges(files);

    // When classifying the whole block
    const excluded = isImportOnly(block, findImportGroups(files[0]));

    // Then its business edit keeps it in the count
    expect(excluded).toBe(false);
  });

  test("a file approval survives unrelated line shifts", async () => {
    // Given two snapshots of the same edit at different source coordinates
    const before = parseInput(patch(1));
    const after = parseInput(patch(20));
    const [saved] = await identifyFiles(before, await identifyChanges(before));

    // When projecting the file mark onto the later snapshot
    const [current] = await identifyFiles(after, await identifyChanges(after));

    // Then context movement does not invalidate the reviewed diff
    expect(matchesChange(saved, current)).toBe(true);
  });

  test("a new block invalidates the file approval", async () => {
    // Given a file with a reviewed edit
    const before = parseInput(patch(1));
    const [saved] = await identifyFiles(before, await identifyChanges(before));
    // And an additional edit in the same file
    const after = parseInput(patch(1) + "@@ -20 +20 @@\n-old();\n+new();\n");

    // When matching its file identity
    const [current] = await identifyFiles(after, await identifyChanges(after));

    // Then the whole-file approval cannot cover the new work
    expect(matchesChange(saved, current)).toBe(false);
  });

  test("changing file mode invalidates its explicit approval", async () => {
    // Given reviewed text in a regular file
    const before = parseInput(patch(1));
    const [saved] = await identifyFiles(before, await identifyChanges(before));
    // And an executable-bit change alongside the same text
    const after = parseInput(
      patch(1).replace("--- a/file.ts", "old mode 100644\nnew mode 100755\n--- a/file.ts"),
    );

    // When matching the file identity
    const [current] = await identifyFiles(after, await identifyChanges(after));

    // Then the previous text approval does not cover the mode change
    expect(matchesChange(saved, current)).toBe(false);
  });

  test("auto-reviewed file patterns cover generated files at their intended paths", () => {
    // Given root-only files and generated basenames in several directories
    const paths = [
      "schema.graphql",
      "yarn.lock",
      "schema/enums.graphql",
      ".history.json",
      "nested/.history.json",
      "metadata.ts",
      "nested/metadata.ts",
      "AuthorCodegen.ts",
      "nested/AuthorCodegen.ts",
      "Codegen.ts",
    ];

    // When classifying their repository-relative paths
    const autoReviewed = paths.filter(isAutoReviewedFile);

    // Then every listed path is always reviewed
    expect(autoReviewed).toEqual(paths);
  });

  test("auto-review patterns do not spread to similar names or unrelated directories", () => {
    // Given paths outside the explicitly allowed filename and directory patterns
    const paths = [
      "nested/schema.graphql",
      "nested/yarn.lock",
      "nested/schema/enums.graphql",
      "other/enums.graphql",
      "metadata.tsx",
      "AuthorCodegen.tsx",
      "AuthorCodegen.test.ts",
      "Authorcodegen.ts",
      "package.json",
      "nested/graphql-codegen-joist.mjs",
      "graphql-codegen-joist.ts",
    ];

    // When classifying them
    const autoReviewed = paths.filter(isAutoReviewedFile);

    // Then they still need ordinary review
    expect(autoReviewed).toEqual([]);
  });

  test("generated entity exports and metadata docs are auto-reviewed", () => {
    // Given the generated entity files at their repository-relative paths
    const paths = ["src/entities/entities.ts", "src/entities/codegen/metadata-docs.ts"];

    // When classifying them
    const autoReviewed = paths.filter(isAutoReviewedFile);

    // Then both files need no manual review
    expect(autoReviewed).toEqual(paths);
  });

  test("entity auto-review rules apply only to their exact paths", () => {
    // Given similarly named files outside the generated entity paths
    const paths = [
      "entities.ts",
      "src/entities.ts",
      "other/entities/entities.ts",
      "metadata-docs.ts",
      "src/entities/metadata-docs.ts",
      "other/entities/codegen/metadata-docs.ts",
    ];

    // When classifying them
    const autoReviewed = paths.filter(isAutoReviewedFile);

    // Then they still need manual review
    expect(autoReviewed).toEqual([]);
  });

  test("the root Joist GraphQL codegen config is auto-reviewed", () => {
    // Given the repository-root Joist GraphQL codegen configuration
    const path = "graphql-codegen-joist.mjs";

    // When classifying the file
    const autoReviewed = isAutoReviewedFile(path);

    // Then changes to this config need no manual review
    expect(autoReviewed).toBe(true);
  });

  test("generated enum resolvers are auto-reviewed only at their intended path", () => {
    // Given the generated resolver and similarly named ordinary source files
    const paths = [
      "src/resolvers/enumResolvers.ts",
      "enumResolvers.ts",
      "other/resolvers/enumResolvers.ts",
      "src/resolvers/enumResolvers.test.ts",
    ];

    // When classifying their repository-relative paths
    const autoReviewed = paths.filter(isAutoReviewedFile);

    // Then only the generated enum resolver needs no manual review
    expect(autoReviewed).toEqual(["src/resolvers/enumResolvers.ts"]);
  });

  test("leading spaces and tabs do not invalidate an edit after it moves", async () => {
    // Given a saved edit with space indentation
    const [saved] = await identifyChanges(
      parseInput(patch(1).replace("-before", "-  before").replace("+after", "+    after")),
    );
    // And the same edit moves and uses tab indentation on both sides
    const [current] = await identifyChanges(
      parseInput(patch(20).replace("-before", "-\tbefore").replace("+after", "+\t\tafter")),
    );
    // When matching their logical identities
    const match = matchesChange(saved, current);
    // Then indentation does not reset completion
    expect(match).toBe(true);
  });

  test("internal whitespace still invalidates an edit", async () => {
    // Given an addition containing a space inside a string
    const [saved] = await identifyChanges(
      parseInput(patch(1).replace("after();", 'after("a b");')),
    );
    // And the string's contents change
    const [current] = await identifyChanges(
      parseInput(patch(1).replace("after();", 'after("ab");')),
    );
    // When matching their logical identities
    const match = matchesChange(saved, current);
    // Then the changed value requires review again
    expect(match).toBe(false);
  });

  test("indentation variants in one comparison remain separate occurrences", async () => {
    // Given two edits differing only in their indentation
    const blocks = await identifyChanges(
      parseInput(patch(1) + "@@ -20 +20 @@\n-  before();\n+\tafter();\n"),
    );
    // When projecting an approval from the first location onto the second
    const match = matchesChange(blocks[0], blocks[1]);
    // Then normalized duplicates cannot share an approval
    expect(match).toBe(false);
  });

  test("adding changed lines still invalidates an edit", async () => {
    // Given a saved one-line replacement
    const [saved] = await identifyChanges(parseInput(patch(1)));
    // And a different changed line joins the replacement
    const expanded = patch(1)
      .replace("@@ -1 +1 @@", "@@ -1 +1,2 @@")
      .replace("+after();", "+  after();\n+  extra();");
    // When matching the expanded edit
    const [current] = await identifyChanges(parseInput(expanded));
    // Then stripping indentation does not ignore additional changed content
    expect(matchesChange(saved, current)).toBe(false);
  });

  test("trailing whitespace remains part of an edit's identity", async () => {
    // Given a saved replacement
    const [saved] = await identifyChanges(parseInput(patch(1)));
    // And only the added line gains a trailing space
    const [current] = await identifyChanges(
      parseInput(patch(1).replace("+after();\n", "+after(); \n")),
    );
    // When matching the fingerprints
    const match = matchesChange(saved, current);
    // Then the indentation policy does not strip trailing whitespace
    expect(match).toBe(false);
  });

  test("indentation normalization preserves changed blank lines", async () => {
    // Given a one-line replacement
    const [saved] = await identifyChanges(parseInput(patch(1)));
    // And the edit adds a whitespace-only line
    const expanded = patch(1)
      .replace("@@ -1 +1 @@", "@@ -1 +1,2 @@")
      .replace("+after();\n", "+after();\n+  \n");
    // When matching the fingerprints
    const [current] = await identifyChanges(parseInput(expanded));
    // Then the extra line is not erased along with its indentation
    expect(matchesChange(saved, current)).toBe(false);
  });
});

/** Supply a one-block edit at an arbitrary source coordinate. */
function patch(line: number) {
  return `diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -${line} +${line} @@\n-before();\n+after();\n`;
}
