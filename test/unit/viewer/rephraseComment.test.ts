import { describe, expect, test } from "bun:test";
import { createTwoFilesPatch } from "diff";
import { parsePatch } from "../../../src/client/viewer/patches";
import { fullSourceDiff } from "../../../src/client/viewer/fullSourceDiff";
import {
  rephraseFromLine,
  rephraseFromSelection,
} from "../../../src/client/viewer/rephraseComment";

describe("rephraseComment", () => {
  test("unwraps contiguous line comments around the focused line", () => {
    // Given a three-line `//` comment above code
    const [file] = parsePatch(
      createTwoFilesPatch(
        "file.ts",
        "file.ts",
        "",
        "  // When a user archives an author,\n  // hide that author's books\n  // from search results.\n  const archived = true;\n",
      ),
    );
    // When rephrasing from the middle comment line
    const body = rephraseFromLine(file, { path: "file.ts", side: "RIGHT", line: 2 });
    // Then the whole paragraph unwraps with the rephrase prefix
    expect(body).toEqual(
      "Rephrase as:\n\nWhen a user archives an author, hide that author's books from search results.",
    );
  });

  test("stops at a blank line-comment separator between paragraphs", () => {
    // Given two `//` paragraphs separated by a bare `//` line
    const [file] = parsePatch(
      createTwoFilesPatch(
        "file.ts",
        "file.ts",
        "",
        "// First paragraph\n// continues here.\n//\n// Second paragraph\n// continues below.\n",
      ),
    );
    // When rephrasing from the second paragraph
    const body = rephraseFromLine(file, { path: "file.ts", side: "RIGHT", line: 5 });
    // Then the result includes only the second paragraph
    expect(body).toEqual("Rephrase as:\n\nSecond paragraph continues below.");
  });

  test("returns undefined on a bare line-comment separator", () => {
    // Given two `//` paragraphs separated by a bare `//` line
    const [file] = parsePatch(
      createTwoFilesPatch("file.ts", "file.ts", "", "// First.\n//\n// Second.\n"),
    );
    // When rephrasing on the bare separator
    const body = rephraseFromLine(file, { path: "file.ts", side: "RIGHT", line: 2 });
    // Then it returns undefined
    expect(body).toEqual(undefined);
  });

  test("unwraps a JSDoc paragraph and stops at blank star lines", () => {
    // Given a JSDoc block with two paragraphs
    const [file] = parsePatch(
      createTwoFilesPatch(
        "file.ts",
        "file.ts",
        "",
        "/**\n * First summary line\n * wraps to a second line.\n *\n * Second paragraph\n * explains the nuance.\n */\nexport function run() {}\n",
      ),
    );
    // When rephrasing from the second paragraph
    const body = rephraseFromLine(file, { path: "file.ts", side: "RIGHT", line: 6 });
    // Then it unwraps only the second paragraph
    expect(body).toEqual("Rephrase as:\n\nSecond paragraph explains the nuance.");
  });

  test("steps from a bare JSDoc opener into the first paragraph", () => {
    // Given a JSDoc comment whose first line is a bare `/**`
    const [file] = parsePatch(
      createTwoFilesPatch(
        "file.ts",
        "file.ts",
        "",
        "/**\n * First line of summary\n * second line of summary.\n *\n * Later detail.\n */\n",
      ),
    );
    // When rephrasing from the bare opener line
    const body = rephraseFromLine(file, { path: "file.ts", side: "RIGHT", line: 1 });
    // Then it unwraps the first paragraph
    expect(body).toEqual("Rephrase as:\n\nFirst line of summary second line of summary.");
  });

  test("does not step from a bare JSDoc opener into a separate comment below", () => {
    // Given a bare `/**` line followed directly by a new single-line JSDoc comment
    const [file] = parsePatch(
      createTwoFilesPatch("file.ts", "file.ts", "", "/**\n/** Next comment. */\n"),
    );
    // When rephrasing from the bare opener
    const body = rephraseFromLine(file, { path: "file.ts", side: "RIGHT", line: 1 });
    // Then it returns undefined
    expect(body).toEqual(undefined);
  });

  test("steps from a bare block-comment closer into the last paragraph", () => {
    // Given a JSDoc comment ending on a bare `*/`
    const [file] = parsePatch(
      createTwoFilesPatch(
        "file.ts",
        "file.ts",
        "",
        "/**\n * First paragraph.\n *\n * Closing paragraph\n * ends here.\n */\n",
      ),
    );
    // When rephrasing from the bare closing line
    const body = rephraseFromLine(file, { path: "file.ts", side: "RIGHT", line: 6 });
    // Then it unwraps the last paragraph
    expect(body).toEqual("Rephrase as:\n\nClosing paragraph ends here.");
  });

  test("returns undefined on a bare star separator inside JSDoc", () => {
    // Given a JSDoc comment with a blank `*` line between paragraphs
    const [file] = parsePatch(
      createTwoFilesPatch("file.ts", "file.ts", "", "/**\n * First.\n *\n * Second.\n */\n"),
    );
    // When rephrasing from the blank `*` line
    const body = rephraseFromLine(file, { path: "file.ts", side: "RIGHT", line: 3 });
    // Then it returns undefined
    expect(body).toEqual(undefined);
  });

  test("extracts a single-line block comment", () => {
    // Given a one-line JSDoc comment
    const [file] = parsePatch(
      createTwoFilesPatch("file.ts", "file.ts", "", "  /** One-line summary. */\n"),
    );
    // When rephrasing that line
    const body = rephraseFromLine(file, { path: "file.ts", side: "RIGHT", line: 1 });
    // Then it strips the delimiters
    expect(body).toEqual("Rephrase as:\n\nOne-line summary.");
  });

  test("includes unchanged comment lines outside the diff hunk when full source is available", () => {
    // Given a six-line `//` comment where only the final line changed
    const oldSource = [
      "// Line one of the comment",
      "// line two of the comment",
      "// line three of the comment",
      "// line four of the comment",
      "// line five of the comment",
      "// old ending.",
      "const value = 1;",
      "",
    ].join("\n");
    const newSource = oldSource.replace("// old ending.", "// new ending.");
    const [partial] = parsePatch(
      createTwoFilesPatch("file.ts", "file.ts", oldSource, newSource, "", "", { context: 3 }),
    );
    // And the diff holds the full old and new source
    const hydrated = fullSourceDiff(partial, {
      oldFile: { name: "file.ts", contents: oldSource },
      newFile: { name: "file.ts", contents: newSource },
    });
    // When rephrasing from the changed line
    const body = rephraseFromLine(hydrated, { path: "file.ts", side: "RIGHT", line: 6 });
    // Then the result includes the unchanged lines above the hunk's three context lines
    expect(body).toEqual(
      "Rephrase as:\n\nLine one of the comment line two of the comment line three of the comment line four of the comment line five of the comment new ending.",
    );
  });

  test("stops at the visible hunk boundary when full source is unavailable", () => {
    // Given a partial diff whose six-line comment starts above the hunk context
    const oldSource = [
      "// Line one outside hunk",
      "// line two outside hunk",
      "// line three in context",
      "// line four in context",
      "// line five in context",
      "// old ending.",
      "const value = 1;",
      "",
    ].join("\n");
    const newSource = oldSource.replace("// old ending.", "// new ending.");
    const [partial] = parsePatch(
      createTwoFilesPatch("file.ts", "file.ts", oldSource, newSource, "", "", { context: 3 }),
    );
    // When rephrasing without full source
    const body = rephraseFromLine(partial, { path: "file.ts", side: "RIGHT", line: 6 });
    // Then the result includes only the lines inside the hunk
    expect(body).toEqual(
      "Rephrase as:\n\nline three in context line four in context line five in context new ending.",
    );
  });

  test("keeps a wrapped multiplication line intact when adjacent lines have no block-comment markers", () => {
    // Given a wrapped multiplication expression whose line starts with `* `
    const [file] = parsePatch(
      createTwoFilesPatch("file.ts", "file.ts", "", "const total =\n  price\n  * quantity;\n"),
    );
    // When rephrasing from the multiplication line
    const body = rephraseFromLine(file, { path: "file.ts", side: "RIGHT", line: 3 });
    // Then it preserves the `*` operator as code
    expect(body).toEqual("Rephrase as:\n\n* quantity;");
  });

  test("does not expand past a block comment followed by code on the same line", () => {
    // Given a line with an inline block comment before code, and a comment below it
    const [file] = parsePatch(
      createTwoFilesPatch(
        "file.ts",
        "file.ts",
        "",
        "/* note */ const count = 1;\n * inside\n */\n",
      ),
    );
    // When rephrasing from the statement line
    const body = rephraseFromLine(file, { path: "file.ts", side: "RIGHT", line: 1 });
    // Then it returns only that line as-is
    expect(body).toEqual("Rephrase as:\n\n/* note */ const count = 1;");
  });

  test("does not walk up into a code line that begins with an inline block comment", () => {
    // Given a statement prefixed with an inline block comment above a JSDoc continuation
    const [file] = parsePatch(
      createTwoFilesPatch(
        "file.ts",
        "file.ts",
        "",
        "/* note */ const count = 1;\n * inside\n */\n",
      ),
    );
    // When rephrasing from the JSDoc line below it
    const body = rephraseFromLine(file, { path: "file.ts", side: "RIGHT", line: 2 });
    // Then it stops before the statement line
    expect(body).toEqual("Rephrase as:\n\ninside");
  });

  test("keeps a trailing inline block comment intact after a closed single-line JSDoc", () => {
    // Given a closed single-line JSDoc followed by code with a trailing inline block comment
    const [file] = parsePatch(
      createTwoFilesPatch("file.ts", "file.ts", "", "/** Summary. */\nconst count = 1; /* hi */\n"),
    );
    // When rephrasing from the code line
    const body = rephraseFromLine(file, { path: "file.ts", side: "RIGHT", line: 2 });
    // Then it keeps the code line intact
    expect(body).toEqual("Rephrase as:\n\nconst count = 1; /* hi */");
  });

  test("falls back to the trimmed line for non-comment lines", () => {
    // Given a regular code line
    const [file] = parsePatch(
      createTwoFilesPatch("file.ts", "file.ts", "", "  return items.length;\n"),
    );
    // When rephrasing that line
    const body = rephraseFromLine(file, { path: "file.ts", side: "RIGHT", line: 1 });
    // Then it returns the trimmed line
    expect(body).toEqual("Rephrase as:\n\nreturn items.length;");
  });

  test("returns undefined on blank lines", () => {
    // Given a blank line
    const [file] = parsePatch(createTwoFilesPatch("file.ts", "file.ts", "", "const a = 1;\n\n"));
    // When rephrasing the blank line
    const body = rephraseFromLine(file, { path: "file.ts", side: "RIGHT", line: 2 });
    // Then it returns undefined
    expect(body).toEqual(undefined);
  });

  test("keeps Markdown bullet markers intact when rephrasing a list item", () => {
    // Given a Markdown file with `* ` bullet items
    const [file] = parsePatch(
      createTwoFilesPatch("README.md", "README.md", "", "* First item\n* Second item\n"),
    );
    // When rephrasing the first bullet line
    const body = rephraseFromLine(file, { path: "README.md", side: "RIGHT", line: 1 });
    // Then it keeps the `*` list marker instead of stripping it as JSDoc
    expect(body).toEqual("Rephrase as:\n\n* First item");
  });

  test("strips `//` markers and unwraps a multi-line comment selection", () => {
    // Given selected text spanning two `//` lines
    const selected = "  // First part of the thought\n  // second part of the thought.";
    // When building a rephrase comment from the selection
    const body = rephraseFromSelection(selected, "file.ts");
    // Then it strips the `//` prefixes and unwraps the lines
    expect(body).toEqual("Rephrase as:\n\nFirst part of the thought second part of the thought.");
  });

  test("strips `//` markers on later lines when the selection starts mid-line", () => {
    // Given a selection that starts after the first line's `//` prefix
    const selected = "starts mid-sentence\n  // and continues on the next line.";
    // When building a rephrase comment from the selection
    const body = rephraseFromSelection(selected, "file.ts");
    // Then it strips the second line's `//` and unwraps the lines
    expect(body).toEqual("Rephrase as:\n\nstarts mid-sentence and continues on the next line.");
  });

  test("preserves paragraph breaks across blank `//` lines in a selection", () => {
    // Given a selection spanning two `//` paragraphs
    const selected = "// First line\n// continues.\n//\n// Second paragraph.";
    // When building a rephrase comment from the selection
    const body = rephraseFromSelection(selected, "file.ts");
    // Then each paragraph unwraps separately
    expect(body).toEqual("Rephrase as:\n\nFirst line continues.\n\nSecond paragraph.");
  });

  test("strips block-comment delimiters and star prefixes from a JSDoc selection", () => {
    // Given a selection spanning a JSDoc block
    const selected = "/**\n * First line\n * second line.\n */";
    // When building a rephrase comment from the selection
    const body = rephraseFromSelection(selected, "file.ts");
    // Then it removes the delimiters and `*` markers
    expect(body).toEqual("Rephrase as:\n\nFirst line second line.");
  });

  test("keeps an inline block comment before code intact in a selection", () => {
    // Given selected text with a leading inline block comment followed by code
    const selected = "/* note */ const count = 1;";
    // When building a rephrase comment from the selection
    const body = rephraseFromSelection(selected, "file.ts");
    // Then it keeps the full statement intact
    expect(body).toEqual("Rephrase as:\n\n/* note */ const count = 1;");
  });

  test("keeps a trailing inline block comment after code intact in a selection", () => {
    // Given selected text with code followed by an inline block comment
    const selected = "const count = 1; /* hi */";
    // When building a rephrase comment from the selection
    const body = rephraseFromSelection(selected, "file.ts");
    // Then it keeps the full statement intact
    expect(body).toEqual("Rephrase as:\n\nconst count = 1; /* hi */");
  });

  test("keeps original line breaks for a multi-line code selection", () => {
    // Given selected code lines with no comment markers
    const selected = "const a = 1;\nconst b = 2;";
    // When building a rephrase comment from the selection
    const body = rephraseFromSelection(selected, "file.ts");
    // Then the line break stays intact
    expect(body).toEqual("Rephrase as:\n\nconst a = 1;\nconst b = 2;");
  });

  test("keeps a wrapped multiplication line intact in a code selection", () => {
    // Given selected code where a continuation line starts with `* `
    const selected = "const total =\n  price\n  * quantity;";
    // When building a rephrase comment from the selection
    const body = rephraseFromSelection(selected, "file.ts");
    // Then it preserves the `*` operator and line breaks instead of stripping `* ` as JSDoc
    expect(body).toEqual("Rephrase as:\n\nconst total =\n  price\n  * quantity;");
  });

  test("keeps Markdown list items intact in a selection", () => {
    // Given selected bullet items in a Markdown file
    const selected = "* First item\n* Second item";
    // When building a rephrase comment from the selection
    const body = rephraseFromSelection(selected, "notes.md");
    // Then it preserves the bullet markers and line breaks
    expect(body).toEqual("Rephrase as:\n\n* First item\n* Second item");
  });

  test("returns undefined for whitespace-only selections", () => {
    // Given a selection containing only whitespace
    // When building a rephrase comment from it
    const body = rephraseFromSelection("  \n\t ", "file.ts");
    // Then it returns undefined
    expect(body).toEqual(undefined);
  });

  test("line scope extracts only the focused comment line without its neighbors", () => {
    // Given a multi-line `//` comment
    const [file] = parsePatch(
      createTwoFilesPatch(
        "file.ts",
        "file.ts",
        "",
        "// First line.\n// Second line.\n// Third line.\n",
      ),
    );
    // When rephrasing with line scope on the middle line
    const body = rephraseFromLine(file, { path: "file.ts", side: "RIGHT", line: 2 }, "line");
    // Then it returns only that line without its `//` prefix
    expect(body).toEqual("Rephrase as:\n\nSecond line.");
  });

  test("line scope returns undefined on a bare JSDoc opener", () => {
    // Given a JSDoc comment starting with a bare `/**`
    const [file] = parsePatch(
      createTwoFilesPatch("file.ts", "file.ts", "", "/**\n * Summary line.\n */\n"),
    );
    // When rephrasing with line scope on the bare opener
    const body = rephraseFromLine(file, { path: "file.ts", side: "RIGHT", line: 1 }, "line");
    // Then it returns undefined
    expect(body).toEqual(undefined);
  });

  test("comment scope stops before a bullet list below an intro line", () => {
    // Given a `//` intro line followed directly by bullet items
    const [file] = parsePatch(
      createTwoFilesPatch(
        "file.ts",
        "file.ts",
        "",
        "// Handle the request:\n// - check permissions first\n// - load the record\n",
      ),
    );
    // When rephrasing the intro line with comment scope
    const body = rephraseFromLine(file, { path: "file.ts", side: "RIGHT", line: 1 }, "comment");
    // Then it keeps only the intro line without swallowing the bullet list
    expect(body).toEqual("Rephrase as:\n\nHandle the request:");
  });

  test("comment scope returns a wrapped bullet item when focused on its continuation line", () => {
    // Given a bulleted `//` comment where the first bullet wraps onto a second line
    const [file] = parsePatch(
      createTwoFilesPatch(
        "file.ts",
        "file.ts",
        "",
        "// Handle the request:\n// - check permissions first\n//   and reject anonymous callers\n// - load the record\n",
      ),
    );
    // When rephrasing from the wrapped continuation line of the first bullet
    const body = rephraseFromLine(file, { path: "file.ts", side: "RIGHT", line: 3 }, "comment");
    // Then it returns only that bullet item unwrapped
    expect(body).toEqual("Rephrase as:\n\n- check permissions first and reject anonymous callers");
  });

  test("comment scope isolates one JSDoc tag entry from adjacent tags and summary", () => {
    // Given a JSDoc block with a summary and wrapped `@param` and `@returns` tags
    const [file] = parsePatch(
      createTwoFilesPatch(
        "file.ts",
        "file.ts",
        "",
        "/**\n * Load a user.\n * @param id the primary key\n *   in the accounts table\n * @returns the user record\n */\n",
      ),
    );
    // When rephrasing from the wrapped `@param` continuation line
    const body = rephraseFromLine(file, { path: "file.ts", side: "RIGHT", line: 4 }, "comment");
    // Then it returns only the `@param` entry
    expect(body).toEqual("Rephrase as:\n\n@param id the primary key in the accounts table");
  });

  test("sentence scope extracts a single wrapped sentence without neighboring sentences", () => {
    // Given a `//` paragraph with three sentences where the middle one wraps across two lines
    const [file] = parsePatch(
      createTwoFilesPatch(
        "file.ts",
        "file.ts",
        "",
        "// First sentence ends here.\n// Second sentence starts on line two\n// and finishes on line three.\n// Third sentence is on line four.\n",
      ),
    );
    // When rephrasing with sentence scope from line three
    const body = rephraseFromLine(file, { path: "file.ts", side: "RIGHT", line: 3 }, "sentence");
    // Then it returns only the second sentence unwrapped
    expect(body).toEqual(
      "Rephrase as:\n\nSecond sentence starts on line two and finishes on line three.",
    );
  });

  test("sentence scope returns every sentence that touches the focused line", () => {
    // Given a `//` paragraph whose first line ends one sentence and starts a second
    const [file] = parsePatch(
      createTwoFilesPatch(
        "file.ts",
        "file.ts",
        "",
        "// Keep the cache warm. Otherwise the first open\n// stalls while the worker boots. Finally, log it.\n",
      ),
    );
    // When rephrasing with sentence scope from line one
    const body = rephraseFromLine(file, { path: "file.ts", side: "RIGHT", line: 1 }, "sentence");
    // Then it returns both sentences touching line one and omits the third sentence
    expect(body).toEqual(
      "Rephrase as:\n\nKeep the cache warm. Otherwise the first open stalls while the worker boots.",
    );
  });

  test("sentence scope keeps abbreviations, inline code dots, decimals, and ellipses intact", () => {
    // Given a comment containing `I.e.`, inline code with a dot, a decimal, and an ellipsis
    const [file] = parsePatch(
      createTwoFilesPatch(
        "file.ts",
        "file.ts",
        "",
        "// I.e. wait... when `foo.bar` returns 1.5, keep it.\n// Otherwise drop it.\n",
      ),
    );
    // When rephrasing with sentence scope from line one
    const body = rephraseFromLine(file, { path: "file.ts", side: "RIGHT", line: 1 }, "sentence");
    // Then the non-terminal dots do not split the first sentence
    expect(body).toEqual("Rephrase as:\n\nI.e. wait... when `foo.bar` returns 1.5, keep it.");
  });

  test("sentence scope keeps a numbered list marker attached to its first sentence", () => {
    // Given a numbered comment item with two sentences
    const [file] = parsePatch(
      createTwoFilesPatch(
        "file.ts",
        "file.ts",
        "",
        "// 1. Verify the signature.\n// Then load the session.\n",
      ),
    );
    // When rephrasing with sentence scope from line one
    const body = rephraseFromLine(file, { path: "file.ts", side: "RIGHT", line: 1 }, "sentence");
    // Then `1.` stays attached to the first sentence
    expect(body).toEqual("Rephrase as:\n\n1. Verify the signature.");
  });
});
