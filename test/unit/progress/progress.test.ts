import { reviewIdFor } from "../../support/reviewIds";
import { hunkApprovals, updateHunkApprovals } from "../../../src/server/progress/logicalHunks";
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { isAutoReviewedFile } from "../../../src/shared/progress/hunkProgress";
import { identifyHunks, isImportOnly, matchesHunk } from "../../../src/shared/diffs/hunkIdentity";
import { findImportGroups } from "../../../src/shared/diffs/importGroups";
import { parsePatch } from "../../../src/client/viewer/patches";
import { Storage } from "../../../src/server/database/storage";
import { createCaller } from "../../../src/server/trpc/router";
import { testServices } from "../../support/testServices";

describe("progress", () => {
  test("unique exact edits retain completion after unrelated lines shift", async () => {
    // Given a reviewed edit and the same edit moved down in the file
    const [saved] = await identifyHunks(parsePatch(patch(1)));
    const [moved] = await identifyHunks(parsePatch(patch(20)));
    // When their identities are compared
    const match = matchesHunk(saved, moved);
    // Then coordinates do not invalidate a unique edit
    expect(match).toBe(true);
  });

  test("duplicate edits require matching old and new coordinates", async () => {
    // Given identical edits in two locations
    const hunks = await identifyHunks(
      parsePatch(patch(1) + "@@ -20 +20 @@\n-before();\n+after();\n"),
    );
    // When the first completion is compared to the second occurrence
    const match = matchesHunk(hunks[0], hunks[1]);
    // Then it cannot mark both occurrences completed
    expect(match).toBe(false);
  });

  test("a duplicate becoming unique remains position dependent", async () => {
    // Given a saved position-dependent mark
    const [saved] = await identifyHunks(parsePatch(patch(1)));
    saved.duplicate = true;
    // And its remaining unique occurrence has moved
    const [moved] = await identifyHunks(parsePatch(patch(20)));
    // When matching after another occurrence disappears
    const match = matchesHunk(saved, moved);
    // Then the position-dependent record is not silently upgraded
    expect(match).toBe(false);
  });

  test("a unique edit becoming duplicated only matches its original coordinates", async () => {
    // Given a unique saved edit
    const [saved] = await identifyHunks(parsePatch(patch(1)));
    // And a new occurrence of that edit appears elsewhere
    const [current] = await identifyHunks(parsePatch(patch(20)));
    current.duplicate = true;
    // When the new duplicate is matched
    const match = matchesHunk(saved, current);
    // Then completion does not spread to the new location
    expect(match).toBe(false);
  });

  test("changed text invalidates a saved completion", async () => {
    // Given an edit whose addition later changes
    const [saved] = await identifyHunks(parsePatch(patch(1)));
    const [changed] = await identifyHunks(parsePatch(patch(1).replace("after();", "different();")));
    // When matching the revised edit
    const match = matchesHunk(saved, changed);
    // Then it requires review again
    expect(match).toBe(false);
  });

  test("serialized approvals survive restarting the database without losing other marks", async () => {
    // Given durable storage and two distinct edits
    const directory = await mkdtemp("/tmp/opencode/biff-progress-");
    let storage = new Storage(`${directory}/biff.sqlite`);
    try {
      const [first] = await identifyHunks(parsePatch(patch(1)));
      const [second] = await identifyHunks(parsePatch(patch(1).replaceAll("file.ts", "second.ts")));
      // When two tabs save concurrently and the server restarts
      await Promise.all([
        updateHunkApprovals(
          storage,
          reviewIdFor(storage, "repo/1"),
          [{ identity: first, reviewed: true }],
          "head",
        ),
        updateHunkApprovals(
          storage,
          reviewIdFor(storage, "repo/1"),
          [{ identity: second, reviewed: true }],
          "head",
        ),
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
      const caller = createCaller(testServices(storage));
      const [identity] = await identifyHunks(parsePatch(patch(1)));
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
    { workingCopy: "first", change: "k".repeat(32), expected: 1 },
    { workingCopy: "first", change: "z".repeat(32), expected: 0 },
    { workingCopy: "second", change: "k".repeat(32), expected: 0 },
  ])("JJ progress is scoped to $workingCopy / $change", async (scenario) => {
    // Given two registered working copies and a completed edit on one JJ change
    const directory = await mkdtemp("/tmp/opencode/biff-jj-progress-");
    const storage = new Storage(`${directory}/biff.sqlite`);
    try {
      for (const id of ["first", "second"])
        storage.db
          .query("INSERT INTO working_copies VALUES (?, ?, ?)")
          .run(id, id, `${directory}/${id}`);
      const [identity] = await identifyHunks(parsePatch(patch(1)));
      await createCaller(testServices(storage)).review.saveApprovals({
        review: { workingCopy: "first", id: "k".repeat(32) },
        head: "a".repeat(40),
        changes: [{ identity, reviewed: true }],
      });

      // When a new server instance loads progress without using the old commit ID
      const restarted = createCaller(testServices(storage));
      const loaded = await restarted.review.approvals({
        review: { workingCopy: scenario.workingCopy, id: scenario.change },
      });

      // Then only the same working copy and stable JJ change retain completion
      expect(loaded).toHaveLength(scenario.expected);
    } finally {
      await storage.close();
      await rm(directory, { recursive: true });
    }
  });
  test("import-only edits are excluded from review progress", async () => {
    // Given an import replacement
    const files = parsePatch(
      patch(1)
        .replace("before();", 'import Old from "old";')
        .replace("after();", 'import New from "new";'),
    );
    const [hunk] = await identifyHunks(files);

    // When classifying the hunk with the same metadata as import folding
    const excluded = isImportOnly(hunk, findImportGroups(files[0]));

    // Then it does not contribute to progress
    expect(excluded).toBe(true);
  });

  test("mixed import and business edits still contribute to review progress", async () => {
    // Given imports adjacent to changed business code in one hunk
    const files = parsePatch(
      'diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1,2 +1,2 @@\n-import Old from "old";\n-const value = 1;\n+import New from "new";\n+const value = 2;\n',
    );
    const [hunk] = await identifyHunks(files);

    // When classifying the whole hunk
    const excluded = isImportOnly(hunk, findImportGroups(files[0]));

    // Then its business edit keeps it in the count
    expect(excluded).toBe(false);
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
    const [saved] = await identifyHunks(
      parsePatch(patch(1).replace("-before", "-  before").replace("+after", "+    after")),
    );
    // And the same edit moves and uses tab indentation on both sides
    const [current] = await identifyHunks(
      parsePatch(patch(20).replace("-before", "-\tbefore").replace("+after", "+\t\tafter")),
    );
    // When matching their logical identities
    const match = matchesHunk(saved, current);
    // Then indentation does not reset completion
    expect(match).toBe(true);
  });

  test("internal whitespace still invalidates an edit", async () => {
    // Given an addition containing a space inside a string
    const [saved] = await identifyHunks(parsePatch(patch(1).replace("after();", 'after("a b");')));
    // And the string's contents change
    const [current] = await identifyHunks(parsePatch(patch(1).replace("after();", 'after("ab");')));
    // When matching their logical identities
    const match = matchesHunk(saved, current);
    // Then the changed value requires review again
    expect(match).toBe(false);
  });

  test("indentation variants in one comparison remain separate occurrences", async () => {
    // Given two edits differing only in their indentation
    const hunks = await identifyHunks(
      parsePatch(patch(1) + "@@ -20 +20 @@\n-  before();\n+\tafter();\n"),
    );
    // When projecting an approval from the first location onto the second
    const match = matchesHunk(hunks[0], hunks[1]);
    // Then normalized duplicates cannot share an approval
    expect(match).toBe(false);
  });

  test("adding changed lines still invalidates an edit", async () => {
    // Given a saved one-line replacement
    const [saved] = await identifyHunks(parsePatch(patch(1)));
    // And a different changed line joins the replacement
    const expanded = patch(1)
      .replace("@@ -1 +1 @@", "@@ -1 +1,2 @@")
      .replace("+after();", "+  after();\n+  extra();");
    // When matching the expanded edit
    const [current] = await identifyHunks(parsePatch(expanded));
    // Then stripping indentation does not ignore additional changed content
    expect(matchesHunk(saved, current)).toBe(false);
  });

  test("trailing whitespace remains part of an edit's identity", async () => {
    // Given a saved replacement
    const [saved] = await identifyHunks(parsePatch(patch(1)));
    // And only the added line gains a trailing space
    const [current] = await identifyHunks(
      parsePatch(patch(1).replace("+after();\n", "+after(); \n")),
    );
    // When matching the fingerprints
    const match = matchesHunk(saved, current);
    // Then the indentation policy does not strip trailing whitespace
    expect(match).toBe(false);
  });

  test("indentation normalization preserves changed blank lines", async () => {
    // Given a one-line replacement
    const [saved] = await identifyHunks(parsePatch(patch(1)));
    // And the edit adds a whitespace-only line
    const expanded = patch(1)
      .replace("@@ -1 +1 @@", "@@ -1 +1,2 @@")
      .replace("+after();\n", "+after();\n+  \n");
    // When matching the fingerprints
    const [current] = await identifyHunks(parsePatch(expanded));
    // Then the extra line is not erased along with its indentation
    expect(matchesHunk(saved, current)).toBe(false);
  });
});

/** Supply a one-hunk edit at an arbitrary source coordinate. */
function patch(line: number) {
  return `diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -${line} +${line} @@\n-before();\n+after();\n`;
}
