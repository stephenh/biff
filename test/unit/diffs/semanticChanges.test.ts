import { reviewIdFor } from "../../support/reviewIds";
import { followUpHunk, followUps } from "../../../src/server/progress/followUps";
import { parsePatchHunks, recordLatestHunks } from "../../../src/server/progress/logicalHunks";
import { beginHunkGeneration } from "../../../src/server/progress/hunkGenerations";
import { describe, expect, test } from "bun:test";
import {
  DiffHunksRenderer,
  hydratePartialDiff,
  parsePatchFiles,
  type FileDiffMetadata,
} from "@pierre/diffs";
import { createTwoFilesPatch } from "diff";
import { splitSemanticChanges } from "../../../src/shared/diffs/semanticChanges";
import { identifyHunks, isImportOnly, matchesHunk } from "../../../src/shared/diffs/hunkIdentity";
import { findImportGroups } from "../../../src/shared/diffs/importGroups";
import { hunkStarts, lineLocation } from "../../../src/client/navigation/navigation";
import { parsePatch } from "../../../src/client/viewer/patches";
import { Storage } from "../../../src/server/database/storage";

const smallRemoval = "legacyOne();\nlegacyTwo();\nlegacyThree();\nlegacyFour();\n";
const replacementPrefix = "setup();\n\nconfigure();\n\n";
const addedLoad =
  "function load() {\n  const config = readConfig();\n  const input = readInput();\n  validate(input);\n  return { config, input };\n}\n\n";
const addedPublish =
  "function publish(input) {\n  const result = format(input);\n  log(result);\n  send(result);\n  notify(result);\n  record(result);\n  save(result);\n  return result;\n}\n";
const largeAddition = replacementPrefix + addedLoad + addedPublish;

describe("semanticChanges", () => {
  test("only the fifth added function loses approval after its body grows", async () => {
    // Given ten independently reviewed functions in one new file
    const source = Array.from(
      { length: 10 },
      (_, index) => `export function f${index + 1}() { return ${index}; }\n`,
    ).join("\n");
    const saved = await identifyHunks(parsePatch(addition(source)));
    // And a longer replacement for only the fifth function
    const changed = source.replace("return 4;", "\n  const value = 40;\n  return value;\n");

    // When the next snapshot is matched against the saved approvals
    const current = await identifyHunks(parsePatch(addition(changed)));
    const reviewed = current.map((hunk) => saved.some((entry) => matchesHunk(entry, hunk)));

    // Then the other nine approvals survive their line shifts
    expect(reviewed).toEqual([true, true, true, true, false, true, true, true, true, true]);
  });

  test("a suite without blank lines remains one review unit", () => {
    // Given a suite containing a hook, nested test statements, and a parameterized test
    const source =
      'describe("suite", () => {\n  beforeEach(() => { setup(); });\n  it("first", () => {\n    const value = 1;\n    expect(value).toBe(1);\n  });\n  test.each([1, 2])("second", (value) => { expect(value).toBe(value); });\n});\n';

    // When its single addition is partitioned
    const hunks = changedText(parsePatch(addition(source))[0]);

    // Then syntax alone does not introduce review boundaries
    expect(hunks).toEqual([source]);
  });

  test("class methods retain decorators and documentation", () => {
    // Given an exported class with documented, decorated methods
    const source =
      "export class Example {\n  value = 1;\n\n  /** First method. */\n  @cached\n  first() { return this.value; }\n\n  second() { return 2; }\n}\n";

    // When partitioning the new class
    const hunks = changedText(parsePatch(addition(source))[0]);

    // Then blank lines separate methods without isolating the class edges
    expect(hunks).toEqual([
      "export class Example {\n  value = 1;\n\n",
      "  /** First method. */\n  @cached\n  first() { return this.value; }\n\n",
      "  second() { return 2; }\n}\n",
    ]);
  });

  test("consecutive imports remain one import-only review hunk", async () => {
    // Given two imports followed by a function
    const files = parsePatch(
      addition('import A from "a";\nimport B from "b";\n\nexport function first() {}\n'),
    );

    // When applying the existing import exclusion to semantic hunks
    const hunks = await identifyHunks(files);
    const excluded = hunks.map((hunk) => isImportOnly(hunk, findImportGroups(files[0])));

    // Then only the grouped imports are excluded from completion counts
    expect(excluded).toEqual([true, false]);
  });

  test("pure deletions retain left-side navigation and comment coordinates", () => {
    // Given two functions removed from an existing file
    const source = "function first() {}\n\nfunction second() {}\n";
    const file = parsePatch(createTwoFilesPatch("file.ts", "file.ts", source, ""))[0];

    // When navigation resolves the new semantic stops
    const locations = hunkStarts(file).map((row) => lineLocation(file, row));

    // Then each function selects its actual old-file line
    expect(locations).toEqual([
      { path: "file.ts", line: 1, side: "LEFT" },
      { path: "file.ts", line: 3, side: "LEFT" },
    ]);
  });

  test("mixed replacements keep their original metadata", () => {
    // Given adjacent old and new versions of two functions
    const patch = createTwoFilesPatch(
      "file.ts",
      "file.ts",
      "function a() { return 1; }\nfunction b() { return 2; }\n",
      "function a() { return 3; }\nfunction b() { return 4; }\n",
    );
    const files = parsePatchFiles(patch, undefined, true).flatMap((entry) => entry.files);
    const original = structuredClone(files);

    // When semantic splitting is requested
    splitSemanticChanges(files);

    // Then no replacement rows or metadata change
    expect(files).toEqual(original);
  });

  test("suite fragments without blank lines remain unsplit", () => {
    // Given a hunk starting with an earlier suite's closure and ending with a new suite opener
    const source =
      '});\n  it("first", () => {});\n  it("second", () => {});\ndescribe("next", () => {\n';

    // When partitioning the incomplete suite
    const hunks = changedText(parsePatch(addition(source))[0]);

    // Then suite syntax does not introduce extra review stops
    expect(hunks).toEqual([source]);
  });

  test("method fragments split without their class header", () => {
    // Given a patch containing complete methods and only the class's closing brace
    const source = "  first(): number { return 1; }\n\n  second(): number { return 2; }\n}\n";

    // When partitioning at the blank line
    const hunks = changedText(parsePatch(addition(source))[0]);

    // Then both methods are independently reviewable without synthesized diff text
    expect(hunks).toEqual([
      "  first(): number { return 1; }\n\n",
      "  second(): number { return 2; }\n}\n",
    ]);
  });

  test("unparseable partial comments remain unsplit", () => {
    // Given an unterminated comment containing code-looking lines
    const source = "/* unfinished\nfunction first() {}\nfunction second() {}\n";

    // When no blank-line boundaries are available
    const hunks = changedText(parsePatch(addition(source))[0]);

    // Then it retains the original hunk
    expect(hunks).toEqual([source]);
  });

  test("renderer coordinates are unchanged by adjacent semantic hunks", async () => {
    // Given a new file with imports, a class, and top-level functions
    const patch = addition(
      'import A from "a";\n\nclass Example {\n  first() {}\n\n  second() {}\n}\n\nfunction third() {}\n',
    );
    const original = parsePatchFiles(patch, undefined, true)[0].files[0];
    const renderer = new DiffHunksRenderer({ diffStyle: "unified", hunkSeparators: "simple" });
    const before = await renderer.asyncRender(original);

    // When the same diff is rendered with semantic hunks
    const after = await new DiffHunksRenderer({
      diffStyle: "unified",
      hunkSeparators: "simple",
    }).asyncRender(parsePatch(patch)[0]);

    // Then its rendered source and line anchors are identical
    expect(after.unifiedContentAST).toEqual(before.unifiedContentAST);
  });

  test("full-source hydration preserves semantic hunk identities", async () => {
    // Given a partial patch with two added functions after omitted context
    const oldSource = "// context\n".repeat(12);
    const newSource = oldSource + "function first() {}\n\nfunction second() {}\n";
    const file = parsePatch(createTwoFilesPatch("file.ts", "file.ts", oldSource, newSource))[0];
    const saved = await identifyHunks([file]);

    // When Pierre hydrates the patch for context expansion
    hydratePartialDiff("merge", file, {
      oldFile: { name: "file.ts", contents: oldSource },
      newFile: { name: "file.ts", contents: newSource },
    });
    const current = await identifyHunks([file]);

    // Then both review identities survive the renderer's metadata rewrite
    expect(current.map((hunk, index) => matchesHunk(saved[index], hunk))).toEqual([true, true]);
  });

  test("server reconciliation retains a flagged semantic hunk", async () => {
    // Given a flag created from the browser's semantic partition
    const storage = new Storage(":memory:");
    try {
      const patch = addition("function first() {}\n\nfunction second() {}\n");
      const [, second] = await identifyHunks(parsePatch(patch));
      await followUpHunk(
        storage,
        reviewIdFor(storage, "example/project/12"),
        "pr",
        second,
        "old",
        true,
      );

      // When the server reconciles the same patch at a new head
      const token = beginHunkGeneration(storage, reviewIdFor(storage, "example/project/12"), "pr");
      await recordLatestHunks(
        storage,
        reviewIdFor(storage, "example/project/12"),
        await parsePatchHunks(patch, "new"),
        "new",
        "pr",
        token,
      );

      // Then its independently computed identities preserve the flag
      expect(followUps(storage, reviewIdFor(storage, "example/project/12"), "pr")).toMatchObject([
        { hash: second.hash },
      ]);
    } finally {
      await storage.close();
    }
  });

  test("an added function body without blank lines stays atomic", () => {
    // Given two statements added inside a function whose braces are patch context
    const patch = createTwoFilesPatch(
      "file.ts",
      "file.ts",
      "function first() {\n}\n",
      "function first() {\n  const one = 1;\n  const two = 2;\n}\n",
    );

    // When partitioning adjacent statements inside the function
    const hunks = changedText(parsePatch(patch)[0]);

    // Then adjacent statements do not become separate review units
    expect(hunks).toEqual(["  const one = 1;\n  const two = 2;\n"]);
  });

  test("adjacent TSX declarations without blank lines stay together", () => {
    // Given adjacent components with multiline JSX
    const source =
      "export const First = () => (\n  <div>first</div>\n);\nexport const Second = () => <div>second</div>;\n";

    // When partitioning a TSX addition
    const hunks = changedText(parsePatch(addition(source).replaceAll("file.ts", "file.tsx"))[0]);

    // Then language syntax does not create boundaries between declarations
    expect(hunks).toEqual([source]);
  });

  test("a trailing comment stays with its preceding function", () => {
    // Given a trailing comment followed by documentation for the next function
    const source =
      "function first() {} // first only\n\n/** Second function. */\nfunction second() {}\n";

    // When the blank line separates the documented functions
    const hunks = changedText(parsePatch(addition(source))[0]);

    // Then only the whole-line documentation moves with the second function
    expect(hunks).toEqual([
      "function first() {} // first only\n\n",
      "/** Second function. */\nfunction second() {}\n",
    ]);
  });

  test("trailing added blanks stay with the last added function before unchanged code", () => {
    // Given added functions separated from an unchanged function by added blank lines
    const existing = "function existing() {}\n";
    const added = "function first() {}\n\nfunction second() {}\n\n  \n";
    const patch = createTwoFilesPatch("file.ts", "file.ts", existing, added + existing);

    // When the added whitespace borders unchanged code
    const hunks = changedText(parsePatch(patch)[0]);

    // Then the last function owns all trailing added whitespace without an extra review unit
    expect(hunks).toEqual(["function first() {}\n\n", "function second() {}\n\n  \n"]);
  });

  test("trailing deleted blanks stay with the last removed function before unchanged code", () => {
    // Given removed functions followed by removed blank lines and an unchanged function
    const existing = "function existing() {}\n";
    const removed = "function first() {}\n\nfunction second() {}\n\n";
    const patch = createTwoFilesPatch("file.ts", "file.ts", removed + existing, existing);

    // When the removed whitespace borders unchanged code
    const hunks = changedText(parsePatch(patch)[0]);

    // Then the last removed function owns the trailing blank rather than a separate review unit
    expect(hunks).toEqual(["function first() {}\n\n", "function second() {}\n\n"]);
  });

  test("Markdown additions split at blank lines, not wrapped paragraph lines", () => {
    // Given a README containing a heading and two paragraphs
    const source = "# Guide\n\nFirst paragraph\ncontinued on another line.\n\nSecond paragraph.\n";
    const patch = createTwoFilesPatch("/dev/null", "README.md", "", source);

    // When its pure addition is partitioned
    const hunks = changedText(parsePatch(patch)[0]);

    // Then each paragraph retains its trailing separator and wrapped lines
    expect(hunks).toEqual([
      "# Guide\n\n",
      "First paragraph\ncontinued on another line.\n\n",
      "Second paragraph.\n",
    ]);
  });

  test("Markdown deletions split at whitespace-only lines without blank review units", () => {
    // Given a deleted document with repeated separators and trailing blanks
    const source = "\r\nFirst paragraph.\r\n  \r\n\r\nSecond paragraph.\r\n\r\n";
    const patch = createTwoFilesPatch("docs/guide.markdown", "/dev/null", source, "");

    // When its pure deletion is partitioned
    const hunks = changedText(parsePatch(patch)[0]);

    // Then separators stay with the preceding paragraph without isolating the file's leading blank
    expect(hunks).toEqual(["\r\nFirst paragraph.\r\n  \r\n\r\n", "Second paragraph.\r\n\r\n"]);
  });

  test("Markdown paragraphs added inside existing context split independently", () => {
    // Given new paragraphs between unchanged paragraphs
    const existing = "# Guide\n\nExisting paragraph.\n";
    const added = "First added paragraph.\n\nSecond added paragraph.\n\n";
    const patch = createTwoFilesPatch(
      "README.md",
      "README.md",
      existing,
      existing.replace("Existing paragraph.", added + "Existing paragraph."),
    );

    // When the hunk includes unchanged paragraphs on either side
    const hunks = changedText(parsePatch(patch)[0]);

    // Then only the added paragraphs become review units, without a trailing blank unit
    expect(hunks).toEqual(["First added paragraph.\n\n", "Second added paragraph.\n\n"]);
  });

  test("mixed Markdown replacements keep their original metadata", () => {
    // Given adjacent old and new versions of two paragraphs
    const patch = createTwoFilesPatch(
      "README.md",
      "README.md",
      "Old first.\n\nOld second.\n",
      "New first.\n\nNew second.\n",
    );
    const files = parsePatchFiles(patch, undefined, true).flatMap((entry) => entry.files);
    const original = structuredClone(files);

    // When semantic splitting is requested
    splitSemanticChanges(files);

    // Then replacement rows and metadata remain unchanged
    expect(files).toEqual(original);
  });

  test("editing one Markdown paragraph preserves approval of the other paragraphs", async () => {
    // Given three independently reviewed paragraphs
    const source = "First paragraph.\n\nSecond paragraph.\n\nThird paragraph.\n";
    const saved = await identifyHunks(
      parsePatch(createTwoFilesPatch("/dev/null", "README.md", "", source)),
    );
    // And a longer replacement for only the middle paragraph
    const changed = source.replace(
      "Second paragraph.",
      "Second paragraph, expanded\nonto another line.",
    );

    // When the next snapshot is matched against the saved approvals
    const current = await identifyHunks(
      parsePatch(createTwoFilesPatch("/dev/null", "README.md", "", changed)),
    );
    const reviewed = current.map((hunk) => saved.some((entry) => matchesHunk(entry, hunk)));

    // Then only the edited paragraph loses approval
    expect(reviewed).toEqual([true, false, true]);
  });

  test("Markdown addition navigation lands on each paragraph's first content line", () => {
    // Given added paragraphs separated by repeated blank and whitespace-only lines
    const source = "First paragraph\ncontinued.\n\n  \nSecond paragraph.\n";
    const file = parsePatch(createTwoFilesPatch("/dev/null", "README.md", "", source))[0];

    // When navigating between semantic hunks
    const locations = hunkStarts(file).map((row) => lineLocation(file, row));

    // Then each stop selects content rather than the preceding separator
    expect(locations).toEqual([
      { path: "README.md", line: 1, side: "RIGHT" },
      { path: "README.md", line: 5, side: "RIGHT" },
    ]);
  });

  test("Markdown deletion navigation lands on each paragraph's first content line", () => {
    // Given removed paragraphs separated by a blank line
    const source = "First paragraph.\n\nSecond paragraph.\n";
    const file = parsePatch(createTwoFilesPatch("docs/guide.md", "/dev/null", source, ""))[0];

    // When navigating between semantic hunks on the old side
    const locations = hunkStarts(file).map((row) => lineLocation(file, row));

    // Then the next stop selects the removed paragraph rather than its separator
    expect(locations).toEqual([
      { path: "docs/guide.md", line: 1, side: "LEFT" },
      { path: "docs/guide.md", line: 3, side: "LEFT" },
    ]);
  });

  test("TypeScript additions keep separator blanks with the preceding declaration", () => {
    // Given added functions with leading, repeated, whitespace-only, and trailing blanks
    const source = "\nfunction first() {}\n\n  \n/** Second function. */\nfunction second() {}\n\n";

    // When its pure addition is partitioned
    const hunks = changedText(parsePatch(addition(source))[0]);

    // Then separators stay with the previous function and documentation stays with the next
    expect(hunks).toEqual([
      "\nfunction first() {}\n\n  \n",
      "/** Second function. */\nfunction second() {}\n\n",
    ]);
  });

  test("TypeScript addition navigation lands on documentation rather than separator blanks", () => {
    // Given functions separated by a blank line before the second function's documentation
    const source = "function first() {}\n\n/** Second function. */\nfunction second() {}\n";
    const file = parsePatch(addition(source))[0];

    // When navigating between semantic hunks
    const locations = hunkStarts(file).map((row) => lineLocation(file, row));

    // Then the next stop selects the documentation's first content line
    expect(locations).toEqual([
      { path: "file.ts", line: 1, side: "RIGHT" },
      { path: "file.ts", line: 3, side: "RIGHT" },
    ]);
  });

  test("TypeScript deletion navigation skips blank separators", () => {
    // Given removed functions separated by repeated blank and whitespace-only lines
    const source = "function first() {}\n\n  \nfunction second() {}\n";
    const file = parsePatch(createTwoFilesPatch("file.ts", "file.ts", source, ""))[0];

    // When navigating between semantic hunks on the old side
    const locations = hunkStarts(file).map((row) => lineLocation(file, row));

    // Then each stop selects a function rather than its separator
    expect(locations).toEqual([
      { path: "file.ts", line: 1, side: "LEFT" },
      { path: "file.ts", line: 4, side: "LEFT" },
    ]);
  });

  test("GraphQL additions split at blank lines between definitions", () => {
    // Given two added GraphQL definitions in a single Git hunk
    const source =
      "type Author {\n  id: ID!\n  name: String!\n}\n\ntype Book {\n  title: String!\n}\n";
    const patch = createTwoFilesPatch("/dev/null", "schema.graphql", "", source);

    // When blank-line splitting is applied
    const hunks = changedText(parsePatch(patch)[0]);

    // Then the blank line separates definitions without splitting their fields
    expect(hunks).toEqual([
      "type Author {\n  id: ID!\n  name: String!\n}\n\n",
      "type Book {\n  title: String!\n}\n",
    ]);
  });

  test("extensionless text uses blank-line chunking", () => {
    // Given an extensionless file containing two paragraphs
    const source = "First section\ncontinued.\n\nSecond section.\n";
    const patch = createTwoFilesPatch("/dev/null", "NOTICE", "", source);

    // When partitioning its pure addition
    const hunks = changedText(parsePatch(patch)[0]);

    // Then no filename or syntax-highlighting recognition is required
    expect(hunks).toEqual(["First section\ncontinued.\n\n", "Second section.\n"]);
  });

  test("plain-text deletions retain repeated separators without blank review units", () => {
    // Given deleted text with leading, whitespace-only, repeated, and trailing CRLF blanks
    const source = "\r\nFirst chunk.\r\n  \r\n\r\nSecond chunk.\r\n\r\n";
    const patch = createTwoFilesPatch("notes.txt", "/dev/null", source, "");

    // When partitioning its pure deletion
    const hunks = changedText(parsePatch(patch)[0]);

    // Then blank separators stay with their text rather than becoming review stops
    expect(hunks).toEqual(["\r\nFirst chunk.\r\n  \r\n\r\n", "Second chunk.\r\n\r\n"]);
  });

  test("fallback chunk navigation selects the next chunk's original line", () => {
    // Given Python functions separated by blank lines
    const source = "def first():\n    return 1\n\n\ndef second():\n    return 2\n";
    const file = parsePatch(createTwoFilesPatch("functions.py", "/dev/null", source, ""))[0];

    // When navigating between removed chunks
    const locations = hunkStarts(file).map((row) => lineLocation(file, row));

    // Then navigation skips separators and preserves old-side comment coordinates
    expect(locations).toEqual([
      { path: "functions.py", line: 1, side: "LEFT" },
      { path: "functions.py", line: 5, side: "LEFT" },
    ]);
  });

  test("mixed fallback replacements retain their original metadata", () => {
    // Given a mixed replacement of GraphQL definitions separated by blanks
    const patch = createTwoFilesPatch(
      "schema.graphql",
      "schema.graphql",
      "type OldFirst { id: ID! }\n\ntype OldSecond { id: ID! }\n",
      "type NewFirst { id: ID! }\n\ntype NewSecond { id: ID! }\n",
    );
    const files = parsePatchFiles(patch, undefined, true).flatMap((entry) => entry.files);
    const original = structuredClone(files);

    // When blank-line splitting is applied
    splitSemanticChanges(files);

    // Then mixed replacements are not rearranged or re-paired
    expect(files).toEqual(original);
  });

  test("binary patches remain unchanged", () => {
    // Given an actual Git binary-file marker rather than source lines
    const patch =
      "diff --git a/image.png b/image.png\nindex 1234567..abcdef0 100644\nBinary files a/image.png and b/image.png differ\n";
    const files = parsePatchFiles(patch, undefined, true).flatMap((entry) => entry.files);
    const original = structuredClone(files);

    // When splitting text chunks
    splitSemanticChanges(files);

    // Then no text hunks or review chunks are invented for binary data
    expect(files).toEqual(original);
  });

  test("editing one GraphQL chunk preserves approval of the others", async () => {
    // Given independently reviewed definitions from a newly added schema
    const source = "type First { id: ID! }\n\ntype Second { id: ID! }\n\ntype Third { id: ID! }\n";
    const saved = await identifyHunks(
      parsePatch(createTwoFilesPatch("/dev/null", "schema.graphql", "", source)),
    );
    // And a longer replacement for only the middle definition
    const changed = source.replace(
      "type Second { id: ID! }",
      "type Second {\n  id: ID!\n  name: String!\n}",
    );

    // When the next schema snapshot is matched against the saved approvals
    const current = await identifyHunks(
      parsePatch(createTwoFilesPatch("/dev/null", "schema.graphql", "", changed)),
    );
    const reviewed = current.map((hunk) => saved.some((entry) => matchesHunk(entry, hunk)));

    // Then only the edited chunk loses approval
    expect(reviewed).toEqual([true, false, true]);
  });

  test("fallback chunks preserve rendered source and line anchors", async () => {
    // Given an added schema rendered without chunking
    const patch = createTwoFilesPatch(
      "/dev/null",
      "schema.graphql",
      "",
      "type First { id: ID! }\n\ntype Second { id: ID! }\n",
    );
    const original = parsePatchFiles(patch, undefined, true)[0].files[0];
    const before = await new DiffHunksRenderer({
      diffStyle: "unified",
      hunkSeparators: "simple",
    }).asyncRender(original);

    // When the same source is rendered as separate review chunks
    const after = await new DiffHunksRenderer({
      diffStyle: "unified",
      hunkSeparators: "simple",
    }).asyncRender(parsePatch(patch)[0]);

    // Then only review boundaries change, not the rendered diff or its coordinates
    expect(after.unifiedContentAST).toEqual(before.unifiedContentAST);
  });

  test("blank lines split an added function body even with complete enclosing context", () => {
    // Given two logical sections added inside an existing TypeScript function
    const patch = createTwoFilesPatch(
      "file.ts",
      "file.ts",
      "function pruneIdOnlyJoins() {\n}\n",
      "function pruneIdOnlyJoins() {\n  const joins = findJoins();\n\n  prune(joins);\n}\n",
    );

    // When the function body is partitioned
    const hunks = changedText(parsePatch(patch)[0]);

    // Then even a small function body splits at its blank line
    expect(hunks).toEqual(["  const joins = findJoins();\n\n", "  prune(joins);\n"]);
  });

  test("blank lines inside a test callback are review boundaries", () => {
    // Given a test with separate setup, action, and assertion paragraphs
    const source =
      'it("works", () => {\n  const value = setup();\n\n  const result = run(value);\n\n  expect(result).toBe(true);\n});\n';

    // When the new test is partitioned
    const hunks = changedText(parsePatch(addition(source))[0]);

    // Then callback syntax does not keep its paragraphs atomic
    expect(hunks).toEqual([
      'it("works", () => {\n  const value = setup();\n\n',
      "  const result = run(value);\n\n",
      "  expect(result).toBe(true);\n});\n",
    ]);
  });

  test("unparseable TypeScript fragments still split at blank lines", () => {
    // Given an incomplete function fragment whose arguments are outside the patch
    const source = "  );\n\n  return result;\n}\n";

    // When partitioning without a language parser
    const hunks = changedText(parsePatch(addition(source))[0]);

    // Then syntax recovery is not required to expose both paragraphs
    expect(hunks).toEqual(["  );\n\n", "  return result;\n}\n"]);
  });

  test("large additions without blank lines remain one review unit", () => {
    // Given more than thirty consecutive changed lines without separators
    const source = Array.from(
      { length: 50 },
      (_, index) => `const value${index} = ${index};\n`,
    ).join("");

    // When partitioning the addition
    const hunks = changedText(parsePatch(addition(source))[0]);

    // Then line count alone does not introduce a boundary
    expect(hunks).toEqual([source]);
  });

  test("repeated splitting preserves paragraph metadata", () => {
    // Given a TypeScript addition already split into paragraphs
    const files = parsePatch(
      addition("function first() {\n  setup();\n\n  run();\n}\n\nfunction second() {}\n"),
    );
    const original = structuredClone(files);

    // When server or client processing applies the splitter again
    splitSemanticChanges(files);

    // Then boundaries and both coordinate systems remain stable
    expect(files).toEqual(original);
  });

  test("four removals plus twenty additions split after the first aligned blank", () => {
    // Given a replacement with a blank after two added rows and another after four
    const patch = createTwoFilesPatch("file.ts", "file.ts", smallRemoval, largeAddition);
    // When partitioning the replacement
    const hunks = changedText(parsePatch(patch)[0]);
    // Then the first cut keeps all four paired rows together and the tail splits normally
    expect(hunks).toEqual([smallRemoval + replacementPrefix, addedLoad, addedPublish]);
  });

  test("a deletion separated by unchanged context still comes after the added tail", () => {
    // Given a large replacement and a later removal across one unchanged line
    const context = "keep();\n";
    const trailing = "obsolete();\n";
    const patch = createTwoFilesPatch(
      "file.ts",
      "file.ts",
      smallRemoval + context + trailing,
      largeAddition + context,
    );
    // When navigating the split change
    const file = parsePatch(patch)[0];
    const locations = hunkStarts(file).map((row) => lineLocation(file, row));
    // Then the additions get their own stops without moving the trailing removal to the front
    expect(locations).toEqual([
      { path: "file.ts", line: 1, side: "RIGHT" },
      { path: "file.ts", line: 5, side: "RIGHT" },
      { path: "file.ts", line: 12, side: "RIGHT" },
      { path: "file.ts", line: 6, side: "LEFT" },
    ]);
  });

  test("a short replacement splits after the last paired row", () => {
    // Given four removed lines and three new calls separated by blank lines
    const patch = createTwoFilesPatch(
      "file.ts",
      "file.ts",
      smallRemoval,
      replacementPrefix + "run();\n",
    );
    // When partitioning the replacement
    const hunks = changedText(parsePatch(patch)[0]);
    // Then the first two calls stay with the removals and the last call stands alone
    expect(hunks).toEqual([smallRemoval + replacementPrefix, "run();\n"]);
  });

  test("five removals stay together even with a long added tail", () => {
    // Given five removals and enough additions to split if the removal cap were ignored
    const removed = smallRemoval + "legacyFive();\n";
    const patch = createTwoFilesPatch("file.ts", "file.ts", removed, largeAddition);
    // When partitioning the replacement
    const hunks = changedText(parsePatch(patch)[0]);
    // Then the larger replacement remains a single review unit
    expect(hunks).toEqual([removed + largeAddition]);
  });

  test("a replacement stays together when its only blank is too early", () => {
    // Given twenty additions with their only cut before all four removed rows are paired
    const added = "setup();\n\n" + "emit(value);\n".repeat(18);
    const patch = createTwoFilesPatch("file.ts", "file.ts", smallRemoval, added);
    // When partitioning the replacement
    const hunks = changedText(parsePatch(patch)[0]);
    // Then no cut is made inside paired rows
    expect(hunks).toEqual([smallRemoval + added]);
  });

  test("editing the added tail preserves approval of the earlier chunks", async () => {
    // Given three independently reviewed chunks from a large replacement
    const patch = createTwoFilesPatch("file.ts", "file.ts", smallRemoval, largeAddition);
    const saved = await identifyHunks(parsePatch(patch));
    // And a follow-up edit in the last chunk
    const edited = largeAddition.replace(
      "  save(result);\n",
      "  save(result);\n  audit(result);\n",
    );
    const nextPatch = createTwoFilesPatch("file.ts", "file.ts", smallRemoval, edited);

    // When matching the new snapshot against the saved approvals
    const current = await identifyHunks(parsePatch(nextPatch));
    const reviewed = current.map((hunk) => saved.some((entry) => matchesHunk(entry, hunk)));

    // Then only the edited chunk needs another review
    expect(reviewed).toEqual([true, true, false]);
  });

  test.each(["unified", "split"] as const)(
    "a split replacement preserves %s renderer rows",
    async (diffStyle) => {
      // Given a replacement with unchanged context on both sides
      const patch = createTwoFilesPatch(
        "file.ts",
        "file.ts",
        "before();\n" + smallRemoval + "after();\n",
        "before();\n" + largeAddition + "after();\n",
      );
      const original = parsePatchFiles(patch, undefined, true)[0].files[0];
      const options = { diffStyle, hunkSeparators: "simple", lineDiffType: "none" } as const;
      const before = await new DiffHunksRenderer(options).asyncRender(original);

      // When rendering the same patch with semantic splitting
      const after = await new DiffHunksRenderer(options).asyncRender(parsePatch(patch)[0]);

      // Then the rendered text, line anchors, and alignment are unchanged
      if (diffStyle === "unified") {
        expect(after.unifiedContentAST).toEqual(before.unifiedContentAST);
      } else {
        expect(after.deletionsContentAST).toEqual(before.deletionsContentAST);
        expect(after.additionsContentAST).toEqual(before.additionsContentAST);
      }
    },
  );
});

/** Build an all-green patch while retaining real new-file metadata. */
function addition(source: string): string {
  return createTwoFilesPatch("/dev/null", "file.ts", "", source);
}

/** Read the exact text assigned to each review unit. */
function changedText(file: FileDiffMetadata): string[] {
  return file.hunks.flatMap((section) =>
    section.hunkContent.flatMap((content) =>
      content.type === "context"
        ? []
        : [
            file.deletionLines
              .slice(content.deletionLineIndex, content.deletionLineIndex + content.deletions)
              .join("") +
              file.additionLines
                .slice(content.additionLineIndex, content.additionLineIndex + content.additions)
                .join(""),
          ],
    ),
  );
}
