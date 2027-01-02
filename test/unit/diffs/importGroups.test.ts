import { describe, expect, test } from "bun:test";
import { findImportGroups, importSourceMayHelp } from "../../../src/shared/diffs/importGroups";
import { parsePatch } from "../../../src/client/viewer/patches";

describe("importGroups", () => {
  test("multiple import edits and unchanged imports form one stanza", () => {
    // Given added, unchanged, deleted, replacement, and changed imports before business code
    const file = patchFile(
      '@@ -1,5 +1,6 @@\n+import { Added } from "added";\n import { Unchanged } from "unchanged";\n-import { Removed } from "removed";\n+import { Replacement } from "replacement";\n import { Last } from "last";\n-import { Before } from "changed";\n+import { After } from "changed";\n const body = true;\n',
    );

    // When import stanzas are classified
    const groups = findImportGroups(file);

    // Then all five changed import lines share one fold, excluding business code
    expect(groups).toMatchObject([{ start: 0, end: 6, changes: 5 }]);
  });

  test("multiline import specifier edits include their unchanged declaration boundaries", () => {
    // Given one changed specifier within a multiline import
    const file = patchFile(
      '@@ -1,4 +1,4 @@\n import {\n-  Before,\n+  After,\n } from "module";\n const body = true;\n',
    );

    // When import stanzas are classified
    const groups = findImportGroups(file);

    // Then the fold includes the complete declaration and both changed specifiers
    expect(groups).toMatchObject([{ start: 0, end: 3, changes: 2 }]);
  });

  test("type-only, side-effect, and TypeScript require imports are recognized", () => {
    // Given TypeScript's supported static import forms
    const file = patchFile(
      '@@ -1 +1,3 @@\n-import Old from "old";\n+import type { Shape } from "types";\n+import "setup";\n+import Legacy = require("legacy");\n',
    );

    // When import stanzas are classified
    const groups = findImportGroups(file);

    // Then all static import forms belong to one group
    expect(groups).toMatchObject([{ start: 0, end: 3, changes: 4 }]);
  });

  test("changed business code separates import groups within the same hunk", () => {
    // Given imports on both sides of a changed statement
    const file = patchFile(
      '@@ -1,3 +1,3 @@\n-import A from "a";\n+import A2 from "a";\n-const business = 1;\n+const business = 2;\n-import B from "b";\n+import B2 from "b";\n',
    );

    // When import stanzas are classified
    const groups = findImportGroups(file);

    // Then old and new business rows remain outside every fold in unified order
    expect(groups).toMatchObject([
      { start: 0, end: 0, changes: 1 },
      { start: 2, end: 3, changes: 2 },
      { start: 5, end: 5, changes: 1 },
    ]);
  });

  test("dynamic imports and strings containing import syntax remain visible", () => {
    // Given executable code rather than static import declarations
    const file = patchFile(
      '@@ -1,2 +1,2 @@\n-const module = import("before");\n+const module = import("after");\n-const example = "import X from x";\n+const example = "import Y from y";\n',
    );

    // When import stanzas are classified
    const groups = findImportGroups(file);

    // Then these statements are not folded
    expect(groups).toEqual([]);
  });

  test("full source identifies a multiline import whose opening is missing from the patch", () => {
    // Given a patch with only a specifier and the end of its declaration
    const file = patchFile('@@ -2,2 +2,2 @@\n-  Before,\n+  After,\n } from "module";\n');
    // And the complete sources prove those lines belong to an import
    const contents = {
      oldFile: { name: file.name, contents: 'import {\n  Before,\n} from "module";\n' },
      newFile: { name: file.name, contents: 'import {\n  After,\n} from "module";\n' },
    };

    // When the complete sources are available
    const groups = findImportGroups(file, contents);

    // Then the fragment can fold together with its native leading context separator
    expect(groups).toMatchObject([{ start: 0, end: 3, changes: 2, leading: true }]);
  });

  test("unknown gaps between hunks are not assumed to contain only imports", () => {
    // Given two import changes separated by omitted source
    const file = patchFile(
      '@@ -1 +1 @@\n-import A from "a";\n+import A2 from "a";\n@@ -10 +10 @@\n-import B from "b";\n+import B2 from "b";\n',
    );

    // When only the patch is available
    const groups = findImportGroups(file);

    // Then the unknown gap remains a boundary
    expect(groups).toMatchObject([
      { start: 0, end: 1 },
      { start: 10, end: 11 },
    ]);
  });

  test("full source joins import edits across omitted unchanged imports", () => {
    // Given two hunks separated by eight unchanged imports
    const file = patchFile(
      '@@ -1 +1 @@\n-import A from "a";\n+import A2 from "a";\n@@ -10 +10 @@\n-import B from "b";\n+import B2 from "b";\n',
    );
    const middle = Array.from(
      { length: 8 },
      (_, index) => `import I${index} from "i${index}";`,
    ).join("\n");
    // And complete sources establish what the gap contains
    const contents = {
      oldFile: { name: file.name, contents: `import A from "a";\n${middle}\nimport B from "b";` },
      newFile: { name: file.name, contents: `import A2 from "a";\n${middle}\nimport B2 from "b";` },
    };

    // When import stanzas are classified against those sources
    const groups = findImportGroups(file, contents);

    // Then all edits share one fold across the native unchanged gap
    expect(groups).toMatchObject([{ start: 0, end: 11, changes: 4 }]);
  });

  test("full source never joins imports across unchanged business code", () => {
    // Given two import edits surrounding an omitted business statement
    const file = patchFile(
      '@@ -1 +1 @@\n-import A from "a";\n+import A2 from "a";\n@@ -3 +3 @@\n-import B from "b";\n+import B2 from "b";\n',
    );
    const contents = {
      oldFile: {
        name: file.name,
        contents: 'import A from "a";\nconst business = 1;\nimport B from "b";',
      },
      newFile: {
        name: file.name,
        contents: 'import A2 from "a";\nconst business = 1;\nimport B2 from "b";',
      },
    };

    // When import stanzas are classified
    const groups = findImportGroups(file, contents);

    // Then the business statement prevents merging
    expect(groups).toMatchObject([
      { start: 0, end: 1 },
      { start: 3, end: 4 },
    ]);
  });

  test("an incomplete import fragment stays visible until its source is known", () => {
    // Given the opening of a multiline import is missing
    const file = patchFile('@@ -2,2 +2,2 @@\n-  Before,\n+  After,\n } from "module";\n');

    // When no full source can confirm the declaration
    const groups = findImportGroups(file);

    // Then uncertain lines remain visible
    expect(groups).toEqual([]);
  });

  test("import folds include changed trailing separators but not unchanged blank context", () => {
    // Given an added import with added separator blanks before unchanged blank context and code
    const file = patchFile(
      '@@ -1,2 +1,5 @@\n+import A from "a";\n+\n+  \n \n const body = true;\n',
    );

    // When import stanzas are classified
    const groups = findImportGroups(file);

    // Then the fold owns the changed separators without swallowing unchanged context
    expect(groups).toMatchObject([{ start: 0, end: 2, changes: 1 }]);
  });
  test("new files do not wait for a redundant source fetch", () => {
    // Given an added migration whose complete source is in the patch
    const file = parsePatch(
      'diff --git a/file.ts b/file.ts\nnew file mode 100644\n--- /dev/null\n+++ b/file.ts\n@@ -0,0 +1,2 @@\n+import { migrate } from "db";\n+migrate();\n',
    )[0];

    // When deciding whether import classification needs GitHub source
    const needed = importSourceMayHelp(file);

    // Then the review can render directly from the patch
    expect(needed).toEqual(false);
  });

  test("deleted files do not need another copy of their source", () => {
    // Given a deleted file whose complete old source is in the patch
    const file = parsePatch(
      'diff --git a/file.ts b/file.ts\ndeleted file mode 100644\n--- a/file.ts\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-import { migrate } from "db";\n-migrate();\n',
    )[0];

    // When deciding whether import classification needs GitHub source
    const needed = importSourceMayHelp(file);

    // Then no source fetch is required
    expect(needed).toEqual(false);
  });

  test("partial edits still fetch missing import context", () => {
    // Given a changed specifier whose import declaration starts outside the patch
    const file = patchFile('@@ -2,2 +2,2 @@\n-  Before,\n+  After,\n } from "module";\n');

    // When deciding whether import classification needs GitHub source
    const needed = importSourceMayHelp(file);

    // Then complete source is still required
    expect(needed).toEqual(true);
  });

  test("full source joins a zero-context insertion to the next import edit", () => {
    // Given a -U0 patch whose first @@ section adds a line and has no old lines
    const file = patchFile(
      '@@ -1,0 +2 @@\n+import Added from "added";\n@@ -3 +4 @@\n-import C from "c";\n+import C2 from "c";\n',
    );
    // And complete sources with an unchanged import between the two sections
    const contents = {
      oldFile: {
        name: file.name,
        contents: 'import A from "a";\nimport B from "b";\nimport C from "c";\nconst x = 1;\n',
      },
      newFile: {
        name: file.name,
        contents:
          'import A from "a";\nimport Added from "added";\nimport B from "b";\nimport C2 from "c";\nconst x = 1;\n',
      },
    };

    // When import stanzas are classified against those sources
    const groups = findImportGroups(file, contents);

    // Then the fold covers the unchanged imports above and between the sections
    expect(groups).toMatchObject([
      {
        start: 0,
        end: 4,
        changes: 3,
        keys: ["LEFT:1", "RIGHT:1", "RIGHT:2", "LEFT:2", "RIGHT:3", "LEFT:3", "RIGHT:4"],
      },
    ]);
  });

  test("saved import lines fold a specifier that the patch alone can't classify", () => {
    // Given a specifier added far below its multiline import's first line
    const patch =
      "diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -10,2 +10,3 @@\n   First,\n+  Second,\n   Third,\n";
    expect(findImportGroups(parsePatch(patch)[0])).toEqual([]);
    // When the server has already classified the added line
    const [file] = parsePatch(patch, { "file.ts": ["RIGHT:11"] });
    // Then only that line folds, and the browser doesn't need the file's source
    expect(findImportGroups(file)).toMatchObject([{ start: 10, end: 10, changes: 1 }]);
    expect(importSourceMayHelp(file)).toBe(false);
  });

  test("a saved import hunk folds together with its own leading blank line", () => {
    // Given a hunk that adds a blank line and a specifier, below context that looks like code
    const patch =
      "diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -10,1 +10,3 @@\n   First,\n+\n+  Second,\n";
    // When the server has classified the whole hunk as an import
    const [file] = parsePatch(patch, { "file.ts": ["RIGHT:11", "RIGHT:12"] });
    // Then the fold covers both added lines
    expect(findImportGroups(file)).toMatchObject([{ start: 10, end: 11, changes: 1 }]);
  });
});

/** Build a TypeScript patch while keeping each scenario's actual hunk text visible. */
function patchFile(body: string) {
  return parsePatch(`diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n${body}`)[0];
}
