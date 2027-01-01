import { describe, expect, test } from "bun:test";
import { viewerProgress } from "../../../src/client/viewer/viewerProgress";
import { identifyPatchUnits } from "../../../src/shared/diffs/hunkIdentity";
import { findImportGroups } from "../../../src/shared/diffs/importGroups";

describe("viewerProgress", () => {
  test("counts reviewable text hunks in each file and across the review", async () => {
    // Given two changes in a.ts and one in b.ts
    const patch = await identifyPatchUnits(
      `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,3 +1,3 @@
-one
+first
 context
-two
+second
diff --git a/b.ts b/b.ts
--- a/b.ts
+++ b/b.ts
@@ -1 +1 @@
-three
+third
`,
      "head",
    );
    // When the reader approves all but the first hunk
    const result = viewerProgress(patch.files, [[], []], {
      ...patch,
      reviewed: (unit) => unit !== patch.hunks[0],
    });
    // Then the file counts agree with the overall count in patch order
    expect(result.reviewableHunks).toEqual(patch.hunks);
    expect(result.totalReviewedHunks).toBe(2);
    expect(result.byFile).toEqual([
      { hunks: patch.hunks.slice(0, 2), reviewed: 1, total: 2, complete: false },
      { hunks: [patch.hunks[2]], reviewed: 1, total: 1, complete: true },
    ]);
    expect(result.reviewedPaths).toEqual(new Set(["b.ts"]));
  });

  test("requires separate approval for a rename even after all text changes are approved", async () => {
    // Given a renamed file with one edited line
    const patch = await identifyPatchUnits(
      `diff --git a/old.ts b/new.ts
similarity index 90%
rename from old.ts
rename to new.ts
--- a/old.ts
+++ b/new.ts
@@ -1 +1 @@
-old
+new
`,
      "head",
    );
    // When the reader approves only the text
    const result = viewerProgress(patch.files, [[]], {
      ...patch,
      reviewed: (unit) => unit.kind !== "metadata",
    });
    // Then the hunk count is complete but the file still needs review
    expect(result.byFile[0]).toMatchObject({ reviewed: 1, total: 1 });
    expect(result.reviewedPaths.size).toBe(0);
  });

  test("marks metadata-only files complete when the reader approves their changes", async () => {
    // Given two files with mode changes but no edits
    const patch = await identifyPatchUnits(
      `diff --git a/a.sh b/a.sh
old mode 100644
new mode 100755
diff --git a/b.sh b/b.sh
old mode 100644
new mode 100755
`,
      "head",
    );
    // When the reader approves only b.sh
    const result = viewerProgress(patch.files, [[], []], {
      ...patch,
      reviewed: (unit) => unit.path === "b.sh",
    });
    // Then only b.sh is complete and neither file contributes to the text count
    expect(result.reviewedPaths).toEqual(new Set(["b.sh"]));
    expect(result.reviewableHunks).toEqual([]);
    expect(result.totalReviewedHunks).toBe(0);
  });

  test("requires every metadata approval for entries that share a path", async () => {
    // Given Git deletes an executable and adds a symlink at the same path
    const patch = await identifyPatchUnits(typeChange, "head");
    // When the reader approves both text hunks but only the symlink's metadata
    const result = viewerProgress(patch.files, [[], []], {
      ...patch,
      reviewed: (unit) => unit.kind !== "metadata" || unit === patch.metadata[1],
    });
    // Then the missing approval keeps both entries open
    expect(result.reviewedPaths.size).toBe(0);
    expect(result.byFile.map((entry) => entry.complete)).toEqual([false, false]);
  });

  test("keeps each entry's text approval separate when two entries share a path", async () => {
    // Given Git replaces an executable with a symlink
    const patch = await identifyPatchUnits(typeChange, "head");
    // When the reader approves everything except the deleted text
    const result = viewerProgress(patch.files, [[], []], {
      ...patch,
      reviewed: (unit) => unit !== patch.hunks[0],
    });
    // Then the symlink counts toward reviewed paths but only its toggle shows complete
    expect(result.reviewedPaths).toEqual(new Set(["a"]));
    expect(result.byFile.map((entry) => entry.complete)).toEqual([false, true]);
  });

  test("finishes import-only and auto-reviewed files without counting their hunks", async () => {
    // Given an import change and a generated file with a mode change
    const patch = await identifyPatchUnits(
      `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1 +1 @@
-import "a";
+import "b";
diff --git a/metadata.ts b/metadata.ts
old mode 100644
new mode 100755
--- a/metadata.ts
+++ b/metadata.ts
@@ -1 +1 @@
-old
+new
`,
      "head",
    );
    // When the reader has approved nothing
    const result = viewerProgress(
      patch.files,
      patch.files.map((file) => findImportGroups(file)),
      {
        ...patch,
        reviewed: () => false,
      },
    );
    // Then neither file needs manual approval
    expect(result.reviewableHunks).toEqual([]);
    expect(result.reviewedPaths).toEqual(new Set(["a.ts", "metadata.ts"]));
  });

  test("leaves all files unmarked when viewing an individual commit", () => {
    // Given a commit outside the full review
    const files = [{ name: "a.ts" }, { name: "metadata.ts" }];
    // When the viewer has no saved progress
    const result = viewerProgress(files, [[], []], undefined);
    // Then even generated files have no review status
    expect(result.reviewedPaths.size).toBe(0);
  });
});

const typeChange = `diff --git a/a b/a
deleted file mode 100755
--- a/a
+++ /dev/null
@@ -1 +0,0 @@
-echo hello
diff --git a/a b/a
new file mode 120000
--- /dev/null
+++ b/a
@@ -0,0 +1 @@
+target
`;
