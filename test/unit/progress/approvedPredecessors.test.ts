import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Storage } from "../../../src/server/database/storage";
import { beginHunkGeneration } from "../../../src/server/progress/hunkGenerations";
import { seeHunk } from "../../../src/server/progress/hunkHistory";
import {
  parsePatchHunks,
  recordLatestHunks,
  updateHunkApprovals,
} from "../../../src/server/progress/logicalHunks";
import { insertReviewIfMissing } from "../../../src/server/reviews/reviewStore";
import { newReviewId } from "../../../src/server/reviews/reviews";
import { createCaller } from "../../../src/server/trpc/router";
import { testServices } from "../../support/testServices";

describe("approvedPredecessors", () => {
  const review = { repo: "example/repo", number: 1 };
  const id = newReviewId();
  const base = "b".repeat(40);
  const first = "a".repeat(40);
  const second = "c".repeat(40);
  const head = "d".repeat(40);
  const path = "options.ts";
  let storage: Storage;

  beforeEach(() => {
    storage = new Storage(":memory:");
    insertReviewIfMissing(storage.db, "example/repo/1", id);
  });
  afterEach(async () => {
    await storage.close();
  });

  test("reading a newer version keeps the last approval as the baseline", async () => {
    // Given I approved 3, even without focusing that hunk
    await approve(first, replacement("3"));
    // And I only read the intermediate edit
    const [middle] = await record(second, replacement("4"));
    await seeHunk(storage, id, middle, { head: second, base });
    // When I open the third version
    const matches = await compare(replacement("5"));
    // Then I compare 5 to 3
    expect(matches).toMatchObject([{ before: ["retries: 3,"] }]);
  });

  test("the latest approval wins even when the first version is more similar", async () => {
    // Given I approved two versions at different times
    await approve(first, replacement("3"));
    await approve(second, replacement("10"));
    // When the author changes the value again
    const matches = await compare(replacement("4"));
    // Then the second approval supplies the old value
    expect(matches).toMatchObject([{ before: ["retries: 10,"] }]);
  });

  test("unapproving a version restores the previous baseline", async () => {
    // Given two approved versions
    await approve(first, replacement("3"));
    const [middle] = await approve(second, replacement("4"));
    // And I undo my second approval
    await updateHunkApprovals(storage, id, [{ identity: middle, reviewed: false }], second);
    // When the author pushes again
    const matches = await compare(replacement("5"));
    // Then the first approval applies
    expect(matches).toMatchObject([{ before: ["retries: 3,"] }]);
  });

  test("a local approval follows the same review to a PR", async () => {
    // Given a local approval
    const [identity] = await record(first, replacement("3"), base, "local");
    await updateHunkApprovals(storage, id, [{ identity, reviewed: true }], first);
    // When a PR push shifts the new line without changing the base
    const matches = await compare("@@ -10 +60 @@\n-original\n+retries: 5,\n");
    // Then the replacement still matches the same base line
    expect(matches).toMatchObject([{ before: ["retries: 3,"] }]);
  });

  test("an observed hunk alone doesn't establish approval", async () => {
    // Given I read the old version
    const [identity] = await record(first, replacement("3"));
    await seeHunk(storage, id, identity, { head: first, base });
    // When the author edits it
    const matches = await compare(replacement("5"));
    // Then there is no approval to compare against
    expect(matches).toEqual([]);
  });

  test("a rebase invalidates the original coordinates", async () => {
    // Given I approved the same line on a different base
    const [identity] = await record(first, replacement("3"), "e".repeat(40));
    await updateHunkApprovals(storage, id, [{ identity, reviewed: true }], first);
    // When the same location changes after a rebase
    const matches = await compare(replacement("5"));
    // Then line numbers alone can't establish a match
    expect(matches).toEqual([]);
  });

  test("a returning approved hunk matches the latest different approval", async () => {
    // Given two approvals
    await approve(first, replacement("3"));
    await approve(second, replacement("4"));
    // When the first version returns
    const matches = await compare(replacement("3"));
    // Then Biff returns the approval for 4
    expect(matches).toMatchObject([{ before: ["retries: 4,"] }]);
  });

  test("a new file can have several independent additions at base line zero", async () => {
    // Given I approved two paragraphs
    await approve(
      first,
      "@@ -0,0 +1,5 @@\n+function one() {\n+  return 1;\n+\n+function two() {\n+  return 2;\n",
    );
    // When both return values change
    const matches = await compare(
      "@@ -0,0 +1,5 @@\n+function one() {\n+  return 3;\n+\n+function two() {\n+  return 4;\n",
    );
    // Then each paragraph has its own predecessor
    expect(matches.map((match) => match.before[0])).toEqual([
      "function one() {",
      "function two() {",
    ]);
  });

  test("a typo in a lone insertion needs no unchanged sibling line", async () => {
    // Given I approved an insertion
    await approve(first, "@@ -10,0 +11 @@\n+const mesage = input;\n");
    // When the author fixes the spelling
    const matches = await compare("@@ -10,0 +11 @@\n+const message = input;\n");
    // Then the insertion point and near-identical text identify the old line
    expect(matches).toMatchObject([{ before: ["const mesage = input;"] }]);
  });

  for (const [name, before, after] of [
    [
      "different insertion point",
      "@@ -10,0 +11 @@\n+const mesage = input;",
      "@@ -20,0 +21 @@\n+const message = input;",
    ],
    [
      "unrelated new code",
      "@@ -10,0 +11 @@\n+const mesage = input;",
      "@@ -10,0 +11 @@\n+initializeLogger();",
    ],
    [
      "only punctuation in common",
      "@@ -10,0 +11,2 @@\n+old();\n+}",
      "@@ -10,0 +11,2 @@\n+newMethod();\n+}",
    ],
    [
      "expanded deletion",
      replacement("3").trimEnd(),
      "@@ -10,2 +10 @@\n-original\n-check();\n+retries: 5,",
    ],
    ["deletion only", replacement("3").trimEnd(), "@@ -10 +9,0 @@\n-original"],
    [
      "duplicate copies",
      "@@ -10,0 +11 @@\n+const mesage = input;\n@@ -20,0 +22 @@\n+const mesage = input;",
      "@@ -10,0 +11 @@\n+const message = input;",
    ],
    [
      "split paragraph",
      "@@ -0,0 +1,2 @@\n+initializeLogger();\n+initializeClient();",
      "@@ -0,0 +1,3 @@\n+initializeLogger();\n+\n+initializeClient();",
    ],
    [
      "merged paragraphs",
      "@@ -0,0 +1,3 @@\n+initializeLogger();\n+\n+initializeClient();",
      "@@ -0,0 +1,2 @@\n+initializeLogger();\n+initializeClient();",
    ],
  ] as const) {
    test(`returns no approved predecessor for ${name}`, async () => {
      // Given I approved the previous patch
      await approve(first, `${before}\n`);
      // When a push changes its shape or removes the identifying text
      const matches = await compare(`${after}\n`);
      // Then Biff doesn't guess which text I approved
      expect(matches).toEqual([]);
    });
  }

  test("two possible bases for the approved head make a comparison ambiguous", async () => {
    // Given I approved a version observed under two bases
    await approve(first, replacement("3"));
    await record(first, replacement("3"), "e".repeat(40));
    // When a new head uses one of the bases
    const matches = await compare(replacement("5"));
    // Then Biff doesn't assume which base I reviewed
    expect(matches).toEqual([]);
  });

  test("shared boilerplate can't identify a paragraph in a new file", async () => {
    // Given a paragraph with a common return statement
    await approve(first, "@@ -0,0 +1,2 @@\n+old();\n+return true;\n");
    // When two new paragraphs end with that statement
    const matches = await compare(
      "@@ -0,0 +1,5 @@\n+one();\n+return true;\n+\n+two();\n+return true;\n",
    );
    // Then neither inherits the old paragraph
    expect(matches).toEqual([]);
  });

  test("a minified replacement doesn't send its old text to the browser", async () => {
    // Given I approved a generated line
    await approve(first, replacement("3".repeat(50000)));
    // When the first digit changes
    const matches = await compare(replacement(`5${"3".repeat(49999)}`));
    // Then the comparison stays small
    expect(matches).toEqual([]);
  });

  test("an older spelling match can't hide a guard removed since the latest approval", async () => {
    // Given I approved a setting
    await approve(first, "@@ -10,0 +11 @@\n+const retries = 3;\n");
    // And I approved a guard alongside it
    await approve(second, "@@ -10,0 +11,2 @@\n+const retries = 3;\n+if (!valid) return;\n");
    // When the agent drops the guard and changes the digit
    const matches = await compare("@@ -10,0 +11 @@\n+const retries = 5;\n");
    // Then the earlier one-line version can't supply a misleading comparison
    expect(matches).toEqual([]);
  });

  test("an approved deletion rules out an older value when the setting returns", async () => {
    // Given I approved three retries
    await approve(first, replacement("3"));
    // And I approved removing the setting
    await approve(second, "@@ -10 +9,0 @@\n-original\n");
    // When the author restores it with a new value
    const matches = await compare(replacement("5"));
    // Then Biff doesn't compare five retries against the older approval of three
    expect(matches).toEqual([]);
  });

  test("a newer approval covering more base lines rules out an older exact match", async () => {
    // Given I approved a change to one setting
    await approve(first, replacement("3"));
    // And I approved removing the next line in the same edit
    await approve(second, "@@ -10,2 +10 @@\n-original\n-check();\n+retries: 4,\n");
    // When the edit covers just the setting again
    const matches = await compare(replacement("5"));
    // Then Biff doesn't skip the second approval to find a match
    expect(matches).toEqual([]);
  });

  test("a newer replacement supersedes an older approved deletion", async () => {
    // Given I approved removing a setting
    await approve(first, "@@ -10 +9,0 @@\n-original\n");
    // And I approved restoring it
    await approve(second, replacement("4"));
    // When the author raises the limit
    const matches = await compare(replacement("5"));
    // Then Biff compares against the restored setting
    expect(matches).toMatchObject([{ before: ["retries: 4,"] }]);
  });

  test("an approved deletion starting one line earlier still covers the setting", async () => {
    // Given I approved three retries on line 10
    await approve(first, replacement("3"));
    // And I approved deleting lines 9 and 10 together
    await approve(second, "@@ -9,2 +8,0 @@\n-check();\n-original\n");
    // When a new edit replaces only line 10
    const matches = await compare(replacement("5"));
    // Then the old value stays out of the comparison
    expect(matches).toEqual([]);
  });

  test("a newer approval inside a larger edit rules out the earlier comparison", async () => {
    // Given I approved a replacement spanning two lines
    await approve(first, "@@ -9,2 +9 @@\n-check();\n-original\n+retries: 3,\n");
    // And I approved a change to just the second line
    await approve(second, replacement("4"));
    // When both lines change again
    const matches = await compare("@@ -9,2 +9 @@\n-check();\n-original\n+retries: 5,\n");
    // Then Biff won't skip over the more recent approval
    expect(matches).toEqual([]);
  });

  /** Record a real patch so tests use the same coordinates and paragraph boundaries as the viewer. */
  async function record(
    version: string,
    body: string,
    parent = base,
    source: "local" | "pr" = "pr",
  ) {
    const units = await parsePatchHunks(
      `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${body}`,
      version,
    );
    await recordLatestHunks(
      storage,
      id,
      units,
      version,
      source,
      beginHunkGeneration(storage, id, source),
      parent,
    );
    return units;
  }

  /** Pin approval times so successive writes in the same millisecond stay ordered. */
  async function approve(version: string, patch: string) {
    const units = await record(version, patch);
    await updateHunkApprovals(
      storage,
      id,
      units.map((identity) => ({ identity, reviewed: true })),
      version,
    );
    storage.db
      .query("UPDATE logical_hunks SET reviewed_at=? WHERE reviewed_head=?")
      .run(version === first ? "2026-01-01" : "2026-01-02", version);
    return units;
  }

  /** Fetch approved predecessors for the new head. */
  async function compare(body: string) {
    await record(head, body);
    return createCaller(testServices(storage)).review.approvedPredecessors({
      review,
      path,
      head,
      base,
    });
  }
});

/** A one-line edit to the same base setting across pushes. */
function replacement(value: string) {
  return `@@ -10 +10 @@\n-original\n+retries: ${value},\n`;
}
