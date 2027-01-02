import { describe, expect, test } from "bun:test";
import { parsePatch } from "../../../src/client/viewer/patches";

describe("patches", () => {
  test("loads every file from a multi-file patch in source order", async () => {
    // Given the bundled TypeScript, GraphQL, and JSON patch
    const patch = await Bun.file(new URL("../../fixtures/demo.diff", import.meta.url)).text();

    // When the patch is opened
    const files = parsePatch(patch);

    // Then the file picker receives every changed file in source order
    expect(files.map((file) => file.name)).toEqual([
      "src/reviews.ts",
      "src/schema/review.graphql",
      "src/settings.json",
    ]);
  });

  test.each(["constructor", "__proto__"])("opens a file named %s", (name) => {
    // Given a file with the name of a built-in property
    const patch = `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-a\n+b\n`;
    // When it opens with no import lines
    const [file] = parsePatch(patch, {});
    // Then none of its lines are imports
    expect(file.importLines).toEqual(new Set());
  });

  test("rejects ordinary text instead of opening an empty review", () => {
    // Given content without any file changes
    const patch = "These are review notes, not a patch.";

    // When the content is opened
    function openPatch() {
      return parsePatch(patch);
    }

    // Then the reader gets an error instead of an empty review
    expect(openPatch).toThrow("No file changes found in this diff.");
  });

  test("rejects a truncated hunk rather than silently losing changes", async () => {
    // Given a valid patch truncated halfway through its first hunk
    const patch = await Bun.file(new URL("../../fixtures/demo.diff", import.meta.url)).text();
    const truncated = patch.split("\n").slice(0, 9).join("\n");

    // When the truncated patch is opened
    function openPatch() {
      return parsePatch(truncated);
    }

    // Then parsing fails instead of returning a partial review
    expect(openPatch).toThrow();
  });
});
