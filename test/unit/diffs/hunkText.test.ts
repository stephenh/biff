import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parsePatchFiles } from "@pierre/diffs";
import {
  identifyHunks,
  identifyMetadata,
  identifyPatchUnits,
} from "../../../src/shared/diffs/hunkIdentity";
import { captureHunkTexts, renderPatch } from "../../../src/shared/diffs/hunkText";
import { splitSemanticChanges } from "../../../src/shared/diffs/semanticChanges";

describe("hunkText", () => {
  test("captures a replacement without surrounding context", async () => {
    // Given a replacement between unchanged lines
    const patch = textPatch("@@ -10,3 +20,3 @@\n context\n-old\n+new\n tail\n");
    // When capturing the parsed changes
    const texts = await capture(patch);
    // Then only the changed text and its actual coordinates are retained
    expect(texts).toEqual([{ diffText: "-old\n+new\n", oldLine: 11, newLine: 21 }]);
  });

  test("uses the old-side insertion point inside a context-bearing hunk", async () => {
    // Given an insertion between two unchanged lines
    const patch = textPatch("@@ -10,2 +20,3 @@\n context\n+added\n tail\n");
    // When capturing the insertion
    const texts = await capture(patch);
    // Then the old side has no changed lines and points after the preceding line
    expect(texts).toEqual([{ diffText: "+added\n", oldLine: 10, newLine: 21 }]);
  });

  test("uses the new-side deletion point inside a context-bearing hunk", async () => {
    // Given a deletion between two unchanged lines
    const patch = textPatch("@@ -10,3 +20,2 @@\n context\n-removed\n tail\n");
    // When capturing the deletion
    const texts = await capture(patch);
    // Then the new side has no changed lines and points after the preceding line
    expect(texts).toEqual([{ diffText: "-removed\n", oldLine: 11, newLine: 20 }]);
  });

  test("preserves a deletion-only hunk's new-side coordinate when there is no context", async () => {
    // Given deleted lines after new line 5
    const patch = textPatch("@@ -6,2 +5,0 @@\n-one\n-two\n");
    // When capturing the deletion
    const texts = await capture(patch);
    // Then the already-correct coordinate on the side with no changed lines is not decremented
    expect(texts).toEqual([{ diffText: "-one\n-two\n", oldLine: 6, newLine: 5 }]);
  });

  test("keeps changes matched across context, hunks, and files", async () => {
    // Given multiple changes and a second file whose unified row indexes restart
    const patch =
      textPatch("@@ -1,3 +1,3 @@\n-a\n+A\n context\n-b\n+B\n@@ -20 +20 @@\n-c\n+C\n") +
      textPatch("@@ -1 +1 @@\n-d\n+D\n", "second.ts");
    // When capturing all changes
    const texts = await capture(patch);
    // Then each hunk receives its own source text and position
    expect(texts).toEqual([
      { diffText: "-a\n+A\n", oldLine: 1, newLine: 1 },
      { diffText: "-b\n+B\n", oldLine: 3, newLine: 3 },
      { diffText: "-c\n+C\n", oldLine: 20, newLine: 20 },
      { diffText: "-d\n+D\n", oldLine: 1, newLine: 1 },
    ]);
  });

  test("captures blank-line-separated additions as separate semantic edits", async () => {
    // Given two inserted paragraphs within unchanged context
    const patch = textPatch("@@ -5,2 +5,5 @@\n context\n+first\n+\n+second\n tail\n");
    // When production semantic splitting precedes capture
    const texts = await capture(patch);
    // Then the blank separator stays attached to the first edit
    expect(texts).toEqual([
      { diffText: "+first\n+\n", oldLine: 5, newLine: 6 },
      { diffText: "+second\n", oldLine: 5, newLine: 8 },
    ]);
  });

  test("captures blank-line-separated deletions as separate semantic edits", async () => {
    // Given two removed paragraphs within unchanged context
    const patch = textPatch("@@ -5,5 +5,2 @@\n context\n-first\n-\n-second\n tail\n");
    // When production semantic splitting precedes capture
    const texts = await capture(patch);
    // Then both edits share the same empty new-side insertion point
    expect(texts).toEqual([
      { diffText: "-first\n-\n", oldLine: 6, newLine: 5 },
      { diffText: "-second\n", oldLine: 8, newLine: 5 },
    ]);
  });

  test("captures absent final newlines on both sides", async () => {
    // Given old and new source that both end without a newline
    const patch = textPatch(
      "@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n",
    );
    // When capturing source text from the parser
    const texts = await capture(patch);
    // Then both missing-newline markers survive capture
    expect(texts).toEqual([
      {
        diffText: "-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n",
        oldLine: 1,
        newLine: 1,
      },
    ]);
  });

  test("does not add a missing-newline marker to the other side", async () => {
    // Given only the new source lacks its final newline
    const patch = textPatch("@@ -1 +1 @@\n-old\n+new\n\\ No newline at end of file\n");
    // When capturing the replacement
    const texts = await capture(patch);
    // Then the old source retains its normal newline
    expect(texts).toEqual([
      { diffText: "-old\n+new\n\\ No newline at end of file\n", oldLine: 1, newLine: 1 },
    ]);
  });

  test("preserves tabs and trailing spaces in captured text", async () => {
    // Given whitespace-sensitive source changes
    const patch = textPatch("@@ -1 +1 @@\n-\told  \n+\tnew \t\n");
    // When capturing the replacement
    const texts = await capture(patch);
    // Then capture does not normalize source whitespace
    expect(texts).toEqual([{ diffText: "-\told  \n+\tnew \t\n", oldLine: 1, newLine: 1 }]);
  });

  test("captures a rename-only change", async () => {
    // Given a file renamed without text changes
    const patch =
      "diff --git a/old.ts b/new.ts\nsimilarity index 100%\nrename from old.ts\nrename to new.ts\n";
    // When capturing metadata identities
    const texts = await capture(patch);
    // Then the rename is retained independently of source coordinates
    expect(texts).toEqual([
      { diffText: "rename from old.ts\nrename to new.ts\n", oldLine: 0, newLine: 0 },
    ]);
  });

  test("keeps each entry's mode when a file changes type at the same path", async () => {
    // Given Git replaces an executable with a symlink
    const patch = readFileSync(
      new URL("../../fixtures/type-change.patch", import.meta.url),
      "utf8",
    );
    // When Biff captures the patch for review history
    const { metadata, texts } = await identifyPatchUnits(patch, "head");
    // Then each metadata unit describes its own diff entry
    expect(metadata.map((unit) => texts.get(unit)?.diffText)).toEqual([
      "deleted file mode 100755\n",
      "new file mode 120000\n",
    ]);
  });

  test("captures executable-mode changes", async () => {
    // Given a file made executable without text changes
    const patch = "diff --git a/script.sh b/script.sh\nold mode 100644\nnew mode 100755\n";
    // When capturing metadata identities
    const texts = await capture(patch);
    // Then both modes are retained
    expect(texts).toEqual([
      { diffText: "old mode 100644\nnew mode 100755\n", oldLine: 0, newLine: 0 },
    ]);
  });

  test("captures an empty new file's metadata and blob identity", async () => {
    // Given a newly added empty file
    const patch =
      "diff --git a/empty.ts b/empty.ts\nnew file mode 100644\nindex 0000000..e69de29\n";
    // When capturing metadata identities
    const texts = await capture(patch);
    // Then file creation remains representable without text hunks
    expect(texts).toEqual([
      { diffText: "new file mode 100644\nindex 0000000..e69de29\n", oldLine: 0, newLine: 0 },
    ]);
  });

  test("captures an empty deleted file's metadata and blob identity", async () => {
    // Given a deleted empty file
    const patch =
      "diff --git a/empty.ts b/empty.ts\ndeleted file mode 100644\nindex e69de29..0000000\n";
    // When capturing metadata identities
    const texts = await capture(patch);
    // Then file deletion remains representable without text hunks
    expect(texts).toEqual([
      { diffText: "deleted file mode 100644\nindex e69de29..0000000\n", oldLine: 0, newLine: 0 },
    ]);
  });

  test("rebuilds changes that share a section, and keeps distant ones apart", async () => {
    // Given two changes with two unchanged lines between them, and a third one further down
    const patch = textPatch(
      "@@ -1,5 +1,7 @@\n top\n-a\n+A\n one\n two\n+b\n+c\n tail\n@@ -40,2 +42,1 @@\n near\n-gone\n",
    );
    // When Biff rebuilds the patch from its hunks
    const rebuilt = await rebuild(patch);
    // Then it has the same sections, and only the quoting of the paths differs
    expect(rebuilt).toEqual(
      patch.replace(
        /diff --git .*\n--- .*\n\+\+\+ .*\n/,
        'diff --git "a/example.ts" "b/example.ts"\n',
      ),
    );
  });

  test("rebuilds a replacement with several paragraphs as one section", async () => {
    // Given a replacement whose additions have three paragraphs
    const patch = textPatch("@@ -4,3 +4,6 @@\n-old\n-older\n+a\n+\n+b\n+\n+c\n tail\n");
    // When Biff rebuilds the patch from the three hunks
    const rebuilt = await rebuild(patch);
    // Then the deletions come first again, in one section
    expect(rebuilt.slice(rebuilt.indexOf("@@"))).toEqual(patch.slice(patch.indexOf("@@")));
  });

  test.each([
    ["an insertion at the top of a file", textPatch("@@ -1,1 +1,2 @@\n+first\n second\n")],
    [
      "a new file with two paragraphs",
      file("new file mode 100644", "@@ -0,0 +1,3 @@\n+a\n+\n+b\n"),
    ],
    ["a new executable", file("new file mode 100755", "@@ -0,0 +1 @@\n+a\n")],
    ["an empty new file", file("new file mode 100644\nindex 0000000..e69de29", "")],
    [
      "a deleted file with two paragraphs",
      file("deleted file mode 100644", "@@ -1,3 +0,0 @@\n-a\n-\n-b\n"),
    ],
    [
      "a symlink replaced with a regular file",
      file("deleted file mode 120000", "@@ -1 +0,0 @@\n-target\n\\ No newline at end of file\n") +
        file("new file mode 100644", "@@ -0,0 +1 @@\n+content\n"),
    ],
    ["a pure rename", file("similarity index 100%\nrename from old.ts\nrename to file.ts", "")],
    [
      "a rename with an edit",
      file(
        "similarity index 90%\nrename from old.ts\nrename to file.ts\nindex 1111111..2222222 100644",
        "@@ -1 +1 @@\n-a\n+b\n",
      ),
    ],
    [
      "a rename whose only edit was whitespace",
      file(
        "similarity index 90%\nrename from old.ts\nrename to file.ts\nindex 1111111..2222222 100644",
        "",
      ),
    ],
    ["a mode change", file("old mode 100644\nnew mode 100755", "")],
    ["a binary change", file("index 1111111..2222222 100644\nBinary files differ", "")],
    [
      "a final line that gains its newline",
      textPatch("@@ -1,2 +1,2 @@\n same\n-last\n\\ No newline at end of file\n+last!\n"),
    ],
    [
      "an unchanged final line without a newline",
      textPatch("@@ -1,2 +1,2 @@\n-a\n+b\n last\n\\ No newline at end of file\n"),
    ],
  ])("rebuilds %s", async (_, patch) => {
    // Given the hunks and metadata that Biff saves for the patch
    const original = await identifyPatchUnits(patch, "head");
    // When Biff rebuilds the patch and parses it again
    const rebuilt = await identifyPatchUnits(await rebuild(patch), "head");
    // Then the same files have the same hunks, at the same lines
    expect(rebuilt.files.map((entry) => [entry.name, entry.type, entry.prevName])).toEqual(
      original.files.map((entry) => [entry.name, entry.type, entry.prevName]),
    );
    expect([...rebuilt.texts]).toEqual([...original.texts]);
  });
});

/** Exercise the production parser, semantic boundaries, and identity matching before capture. */
async function capture(patch: string) {
  const files = splitSemanticChanges(
    parsePatchFiles(patch, undefined, true).flatMap((entry) => entry.files),
  );
  const hunks = await identifyHunks(files);
  const metadata = await identifyMetadata(files, "head");
  const texts = captureHunkTexts(files, hunks, metadata);
  return [...hunks, ...metadata].map((unit) => texts.get(unit));
}

/** Wrap real unified hunk text in a regular file patch. */
function textPatch(hunks: string, path = "example.ts"): string {
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${hunks}`;
}

/** Rebuild a patch from the hunks Biff saves for it. */
async function rebuild(patch: string): Promise<string> {
  const { texts } = await identifyPatchUnits(patch, "head");
  return renderPatch(
    [...texts].map((entry) => ({ ...entry[1], path: entry[0].path, kind: entry[0].kind })),
  );
}

/** One `file.ts` entry with the given metadata lines and `@@` sections. */
function file(metadata: string, sections: string): string {
  return `diff --git a/file.ts b/file.ts\n${metadata}\n${sections}`;
}
