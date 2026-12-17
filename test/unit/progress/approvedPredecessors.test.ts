import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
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
    setSystemTime();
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
    expect(matches).toMatchObject([{ before: ["retries: 3,"], source: "approved" }]);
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

  test("Biff ignores unread versions when comparing hunks", async () => {
    // Given Biff recorded the old version without me reading it
    await record(first, replacement("3"));
    // When the author edits it
    const matches = await compare(replacement("5"));
    // Then there is no version to compare against
    expect(matches).toEqual([]);
  });

  test("a rebase invalidates the original coordinates", async () => {
    // Given I approved the same line on a different base
    await approve(first, replacement("3"), "e".repeat(40));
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

  test("a new GraphQL input keeps its approval baseline across a rebase", async () => {
    // Given I approved the input before the base changed
    const input = "@@ -0,0 +1,3 @@\n+input BookSearchFilter {\n";
    await approve(first, `${input}+  book: ID\n+}\n`, "e".repeat(40));
    // When the author changes the field after rebasing
    const matches = await compare(`${input}+  book: ID!\n+}\n`);
    // Then the input name identifies the approved definition
    expect(matches).toMatchObject([{ before: ["input BookSearchFilter {", "  book: ID", "}"] }]);
  });

  test("Biff matches a rewrapped paragraph to its latest approved version", async () => {
    // Given I approved two versions of a paragraph
    await approve(
      first,
      "@@ -0,0 +1,2 @@\n+The table holds one row for each\n+available option in the group.\n",
    );
    await approve(
      second,
      "@@ -0,0 +1,2 @@\n+The table has one row for each\n+available option in the group.\n",
    );
    // When I open a rewrite next to another paragraph
    const matches = await compare(
      "@@ -0,0 +1,4 @@\n+The table has one row for\n+each available option in this group.\n+\n+Another paragraph.\n",
    );
    // Then the shared phrase identifies the newer wording
    expect(matches).toMatchObject([
      { before: ["The table has one row for each", "available option in the group."] },
    ]);
  });

  test("an unrelated removed paragraph does not invalidate every match in a new document", async () => {
    // Given I approved two paragraphs together
    await approve(
      first,
      "@@ -0,0 +1,3 @@\n+The table groups the rows by cost.\n+\n+Choose a color.\n",
    );
    // When one changes and another disappears
    const matches = await compare(
      "@@ -0,0 +1,3 @@\n+The table groups the rows by price.\n+\n+See the examples.\n",
    );
    // Then the remaining paragraph still has a unique match
    expect(matches.map((match) => match.before[0])).toEqual(["The table groups the rows by cost."]);
  });

  test("a shared phrase cannot choose between two paragraphs", async () => {
    // Given I approved a description of a table
    await approve(first, "@@ -0,0 +1 @@\n+The table groups the rows by color.\n");
    // When two descriptions share its opening
    const matches = await compare(
      "@@ -0,0 +1,3 @@\n+The table groups the rows by cost.\n+\n+The table groups the rows by size.\n",
    );
    // Then neither paragraph inherits the old description
    expect(matches).toEqual([]);
  });

  test("a later unmatched guard still rules out older code in a multi-hunk file", async () => {
    // Given I approved an operation before and after adding a guard and renaming it
    await approve(first, "@@ -0,0 +1,2 @@\n+function saveInput() {\n+  save(3);\n");
    await approve(
      second,
      "@@ -0,0 +1,3 @@\n+function saveValidInput() {\n+  if (!valid) return;\n+  save(3);\n",
    );
    // When the original name returns without the guard alongside unrelated code
    const matches = await compare(
      "@@ -0,0 +1,4 @@\n+function saveInput() {\n+  save(5);\n+\n+startServer();\n",
    );
    // Then Biff skips the comparison rather than hiding the deleted guard
    expect(matches).toEqual([]);
  });

  test("a sentence in a standalone comment can identify an edit in a source file", async () => {
    // Given an approved comment between two functions
    const sample =
      "@@ -0,0 +1,5 @@\n+start();\n+\n+// The table groups the rows by cost.\n+\n+finish();\n";
    await approve(first, sample);
    // When the last word changes
    const matches = await compare(sample.replace("by cost", "by price"));
    // Then the phrase identifies the comment without matching either function
    expect(matches.map((match) => match.before[0])).toEqual([
      "// The table groups the rows by cost.",
    ]);
  });

  test("a shared phrase inside an assignment is not a paragraph match", async () => {
    // Given a string assigned to a setting
    await approve(first, '@@ -0,0 +1 @@\n+const label = "The table groups the rows by cost.";\n');
    // When another setting uses a similar label
    const matches = await compare(
      '@@ -0,0 +1 @@\n+const title = "The table groups the rows by availability.";\n',
    );
    // Then a matching phrase alone cannot pair two statements
    expect(matches).toEqual([]);
  });

  test("a later approved rewrite rules out the original paragraph even if its wording returns", async () => {
    // Given I approved a description and then an entirely different explanation
    await approve(first, "@@ -0,0 +1 @@\n+The table groups the rows by cost.\n");
    await approve(second, "@@ -0,0 +1 @@\n+Choose a category to see the available options.\n");
    // When a third version resembles only the first
    const matches = await compare("@@ -0,0 +1 @@\n+The table groups the rows by price.\n");
    // Then Biff does not skip over the last approval
    expect(matches).toEqual([]);
  });

  test("two paragraphs can be approved on different pushes and still be independent", async () => {
    // Given I approved one paragraph
    await approve(first, "@@ -0,0 +1,2 @@\n+The table groups the rows by cost.\n+\n");
    // And I approved another while the first was still present
    const [, other] = await record(
      second,
      "@@ -0,0 +1,3 @@\n+The table groups the rows by cost.\n+\n+Choose a color.\n",
    );
    await updateHunkApprovals(storage, id, [{ identity: other, reviewed: true }], second);
    // When the first changes and the second disappears
    const matches = await compare("@@ -0,0 +1 @@\n+The table groups the rows by price.\n");
    // Then the second approval does not supersede the first
    expect(matches.map((match) => match.before[0])).toEqual(["The table groups the rows by cost."]);
  });

  test("Biff matches later edits at the approved hunk's new position after a rebase", async () => {
    // Given I approved three retries on line 5 of the original base
    await approve(first, "@@ -5 +5 @@\n-original\n+retries: 3,\n", "e".repeat(40));
    // And Biff saw that exact change on line 10 after the rebase
    await record(second, replacement("3"));
    // When the author edits the setting again
    const matches = await compare(replacement("5"));
    // Then Biff uses the approved value at its new position
    expect(matches).toMatchObject([{ before: ["retries: 3,"] }]);
  });

  test("Biff counts an approved insertion once across repeated pushes after a rebase", async () => {
    // Given I approved an insertion in the middle of the file
    const patch = "@@ -9,0 +10,2 @@\n+// Save the current settings.\n+saveSettings();\n";
    await approve(first, patch, "e".repeat(40));
    // And Biff saw it after base line 9 on two pushes, even though its displayed line moved
    await record(second, patch);
    await record("f".repeat(40), patch.replace("+10,2", "+12,2"));
    // When the author rewrites the comment
    const matches = await compare(patch.replace("current", "updated"));
    // Then seeing the approved version twice doesn't make it ambiguous
    expect(matches).toMatchObject([
      { before: ["// Save the current settings.", "saveSettings();"] },
    ]);
  });

  test("a different version on the new base cannot locate an approval", async () => {
    // Given I approved three retries before the rebase
    await approve(first, replacement("3"), "e".repeat(40));
    // And Biff only saw four retries after the rebase
    await record(second, replacement("4"));
    // When the author edits that same line again
    const matches = await compare(replacement("5"));
    // Then neither the old line number nor the unapproved edit supplies a baseline
    expect(matches).toEqual([]);
  });

  test("Biff skips an approval when the edit appears at different base lines after a rebase", async () => {
    // Given I approved an edit before the rebase
    await approve(first, replacement("3"), "e".repeat(40));
    // And the same edit appeared at two different base lines on later pushes
    await record(second, replacement("3"));
    await record("f".repeat(40), "@@ -20 +20 @@\n-original\n+retries: 3,\n");
    // When one of those lines changes
    const matches = await compare(replacement("5"));
    // Then Biff doesn't guess which position I reviewed
    expect(matches).toEqual([]);
  });

  test("Biff uses the latest seen version when I haven't approved the hunk", async () => {
    // Given I read the first version without approving it
    await readFirstSetting();
    // And I read the second version later
    const [middle] = await record(second, replacement("4"));
    await seeHunk(storage, id, middle, { head: second, base });
    // When the author pushes a third version
    const matches = await compare(replacement("5"));
    // Then the comparison uses the second value without calling it approved
    expect(matches).toMatchObject([{ before: ["retries: 4,"], source: "seen" }]);
  });

  test("Biff chooses an approved or seen version separately for each paragraph", async () => {
    // Given I approved the first paragraph but only read the second
    const patch =
      "@@ -0,0 +1,5 @@\n+function one() {\n+  return 1;\n+\n+function two() {\n+  return 2;\n";
    const [one, two] = await record(first, patch);
    await updateHunkApprovals(storage, id, [{ identity: one, reviewed: true }], first);
    await seeHunk(storage, id, two, { head: first, base });
    // And I read a new version of the first paragraph without approving it
    const [edited] = await record(second, patch.replace("return 1", "return 3"));
    await seeHunk(storage, id, edited, { head: second, base });
    // When both paragraphs change
    const matches = await compare(
      patch.replace("return 1", "return 4").replace("return 2", "return 5"),
    );
    // Then the first comparison uses the approval and the second uses the version I read
    expect(matches).toMatchObject([
      { before: ["function one() {", "  return 1;", ""], source: "approved" },
      { before: ["function two() {", "  return 2;"], source: "seen" },
    ]);
  });

  test("Biff skips the old value when the author restores a setting after I approved its deletion", async () => {
    // Given I read the original setting
    await readFirstSetting();
    // And I approved removing it
    await approve(second, "@@ -10 +9,0 @@\n-original\n");
    // When the author restores the setting with a different value
    const matches = await compare(replacement("5"));
    // Then Biff doesn't compare the restored setting with the discarded value
    expect(matches).toEqual([]);
  });

  test("Biff skips a seen edit that moved between two positions on the same base", async () => {
    // Given the reader has line 10 open while a background refresh moves the edit to line 20
    const [old] = await record(first, replacement("3"));
    await record(second, "@@ -20 +20 @@\n-original\n+retries: 3,\n");
    // And the reader focuses the original line
    await seeHunk(storage, id, old, { head: first, base });
    // When a different value appears on line 20
    const matches = await compare("@@ -20 +20 @@\n-original\n+retries: 5,\n");
    // Then the time of the refresh cannot identify which line the reader saw
    expect(matches).toEqual([]);
  });

  test("older tabs that only understand approvals never receive a seen version", async () => {
    // Given I read the original setting without approving it
    await readFirstSetting();
    // And the author changed it
    await record(head, replacement("5"));
    // When a tab opened before the upgrade omits includeSeen
    const matches = await createCaller(testServices(storage)).review.approvedPredecessors({
      review,
      path,
      head,
      base,
    });
    // Then the tab has no old value to label as approved
    expect(matches).toEqual([]);
  });

  test("a comment still matches when the last word wraps onto its own line", async () => {
    // Given I approved a comment in a new file
    await approve(first, "@@ -0,0 +1,2 @@\n+// The price includes a slab for\n+// each kitchen.\n");
    // When one extra word pushes the last word onto a line of its own
    const matches = await compare(
      "@@ -0,0 +1,2 @@\n+// The price includes a slab for each new\n+// kitchen.\n",
    );
    // Then the shared phrase identifies the approved comment
    expect(matches).toMatchObject([
      { before: ["// The price includes a slab for", "// each kitchen."] },
    ]);
  });

  /** Focus the original setting without approving it. */
  async function readFirstSetting() {
    const [old] = await record(first, replacement("3"));
    await seeHunk(storage, id, old, { head: first, base });
  }

  /** Record a real patch so tests use the same coordinates and paragraph boundaries as the viewer. */
  async function record(
    version: string,
    body: string,
    parent = base,
    source: "local" | "pr" = "pr",
  ) {
    // Give each push a distinct millisecond so reads and approvals on successive pushes stay ordered.
    setSystemTime(new Date(Date.now() + 1));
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

  /** Approve every hunk in one push at the same time. */
  async function approve(version: string, patch: string, parent = base) {
    const units = await record(version, patch, parent);
    await updateHunkApprovals(
      storage,
      id,
      units.map((identity) => ({ identity, reviewed: true })),
      version,
    );
    return units;
  }

  /** Fetch the inline comparisons for the new head. */
  async function compare(body: string) {
    await record(head, body);
    return createCaller(testServices(storage)).review.approvedPredecessors({
      review,
      path,
      includeSeen: true,
      head,
      base,
    });
  }
});

/** A one-line edit to the same base setting across pushes. */
function replacement(value: string) {
  return `@@ -10 +10 @@\n-original\n+retries: ${value},\n`;
}
