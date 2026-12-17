import { describe, expect, test } from "bun:test";
import { approvalEdits } from "../../../src/client/progress/approvalEdits";

describe("approvalEdits", () => {
  test("a replacement shows the old and new digit", () => {
    // Given I approved three retries
    const before = ["retries: 3,"];
    // When the author raises the limit
    const edits = approvalEdits(before, ["retries: 5,"], "example.ts");
    // Then only the 5 gets a highlight, preceded by a struck 3
    expect(edits).toEqual([{ offset: 0, changes: [{ start: 9, end: 10, removed: "3" }] }]);
  });

  test("removing a negation still leaves a visible strike", () => {
    // Given I approved a guard
    const before = ["if (!valid) return;"];
    // When the agent inverts it
    const edits = approvalEdits(before, ["if (valid) return;"], "example.ts");
    // Then the removed operator appears just before valid
    expect(edits).toEqual([{ offset: 0, changes: [{ start: 4, end: 4, removed: "!" }] }]);
  });

  test("new parameters don't strike unchanged text", () => {
    // Given a call with one argument
    const before = ["save(input);"];
    // When a second argument appears
    const edits = approvalEdits(before, ["save(input, force);"], "example.ts");
    // Then only the new argument gets a highlight
    expect(edits).toEqual([{ offset: 0, changes: [{ start: 10, end: 17, removed: "" }] }]);
  });

  test("a trailing character can disappear after a surrogate pair", () => {
    // Given a line with a two-unit emoji
    const before = ["notify('🥳');"];
    // When the author removes the semicolon
    const edits = approvalEdits(before, ["notify('🥳')"], "example.ts");
    // Then the strike lands at the DOM end offset
    expect(edits).toEqual([{ offset: 0, changes: [{ start: 12, end: 12, removed: ";" }] }]);
  });

  test("two edits on one line use the current columns", () => {
    // Given I approved two settings
    const before = ["set(10, 20);"];
    // When both values shrink
    const edits = approvalEdits(before, ["set(1, 2);"], "example.ts");
    // Then the second strike accounts for the first missing digit
    expect(edits).toEqual([
      {
        offset: 0,
        changes: [
          { start: 5, end: 5, removed: "0" },
          { start: 8, end: 8, removed: "0" },
        ],
      },
    ]);
  });

  test("insertions don't highlight the lines shifted below them", () => {
    // Given a previously approved block
    const before = ["start();", "finish();"];
    // When lines appear in the middle and at the end
    const edits = approvalEdits(
      before,
      ["start();", "check();", "finish();", "save();", "log();"],
      "example.ts",
    );
    // Then only the three extra rows are new
    expect(edits).toEqual([{ offset: 1 }, { offset: 3 }, { offset: 4 }]);
  });

  test("independent edits survive a change of indentation", () => {
    // Given three approved lines
    const before = ["x = 1;", "unchanged();", "y = 2;"];
    // When the block moves inside a conditional and two values change
    const edits = approvalEdits(before, ["  x = 3;", "  unchanged();", "  y = 4;"], "example.ts");
    // Then only those values have strikes at the new columns
    expect(edits).toEqual([
      { offset: 0, changes: [{ start: 6, end: 7, removed: "1" }] },
      { offset: 2, changes: [{ start: 6, end: 7, removed: "2" }] },
    ]);
  });

  test("an inserted line can sit immediately after an edit", () => {
    // Given one setting
    const before = ["retries: 3,"];
    // When a push edits it and appends another
    const edits = approvalEdits(before, ["retries: 5,", "backoff: true,"], "example.ts");
    // Then the old digit is struck and the second row is entirely new
    expect(edits).toEqual([
      { offset: 0, changes: [{ start: 9, end: 10, removed: "3" }] },
      { offset: 1 },
    ]);
  });

  for (const [name, oldLines, newLines] of [
    ["two plausible replacements", ["retries: 3,"], ["retries: 5,", "retries: 7,"]],
    ["a missing guard", ["start();", "if (!valid) return;", "end();"], ["start();", "end();"]],
    ["a reordered block", ["first();", "second();"], ["second();", "first();"]],
    ["a full rewrite", ["readSettings();"], ["throw new Error();"]],
    ["a minified line", ["x".repeat(10000)], ["x".repeat(10001)]],
    ["only indentation", ["  return true;"], ["return true;"]],
    [
      "a partial match that would hide a deletion",
      ["a = 3;", "keep();", "check();"],
      ["a = 4;", "keep();"],
    ],
  ] as const) {
    test(`leave the full hunk unmarked for ${name}`, () => {
      // Given a previously approved block
      const before = [...oldLines];
      // When we can't show a useful, complete inline comparison
      const edits = approvalEdits(before, [...newLines], "example.ts");
      // Then the reader sees the normal diff
      expect(edits).toEqual([]);
    });
  }

  test("a new line before a replacement shifts the highlight to the edited line", () => {
    // Given I approved the retry limit
    const before = ["start();", "retries: 3,"];
    // When a push inserts a setting before the new limit
    const edits = approvalEdits(
      before,
      ["start();", "backoff: true,", "retries: 5,"],
      "example.ts",
    );
    // Then the strike belongs to the third line
    expect(edits).toEqual([
      { offset: 1 },
      { offset: 2, changes: [{ start: 9, end: 10, removed: "3" }] },
    ]);
  });

  test("adjacent replacements pair each line with its own approved value", () => {
    // Given two approved settings
    const before = ["retries: 3,", "timeout: 4,"];
    // When both values change together
    const edits = approvalEdits(before, ["retries: 5,", "timeout: 6,"], "example.ts");
    // Then each line strikes its previous value
    expect(edits).toEqual([
      { offset: 0, changes: [{ start: 9, end: 10, removed: "3" }] },
      { offset: 1, changes: [{ start: 9, end: 10, removed: "4" }] },
    ]);
  });

  for (const [before, after, expected] of [
    ["Repaint", "Update", "~~Repaint~~**Update**"],
    ["foo", "food", "foo**d**"],
    ["mesage", "message", "mes**s**age"],
    ["retries", "retry", "retr~~ies~~**y**"],
    ["getUser", "getAccount", "get~~User~~**Account**"],
    ["enabled", "disabled", "~~enabled~~**disabled**"],
    ["timeout: 300", "timeout: 500", "timeout: ~~3~~**5**00"],
    ["if (valid)", "if (!valid)", "if (**!**valid)"],
    ["===", "!==", "~~=~~**!**=="],
    [
      "Repaint the window it already mounted.",
      "Update the mounted rows.",
      "~~Repaint~~**Update** the ~~window it already ~~mounted** rows**.",
    ],
    ["getUserName()", "getAccountName()", "get~~User~~**Account**Name()"],
    ["loadHTTPServer()", "loadHTTPSClient()", "loadHTTP**S**~~Server~~**Client**()"],
    ["is_enabled", "is_disabled", "is_~~enabled~~**disabled**"],
    ["username", "user_name", "user**_**name"],
    ["user_name", "username", "user~~_~~name"],
    ["username", "userName", "user~~n~~**N**ame"],
    ["const active = true;", "const active = false;", "const active = ~~true~~**false**;"],
    ["x === 300", "x !== 500", "x ~~=~~**!**== ~~3~~**5**00"],
    ["notify('🥳 Repaint')", "  notify('🥳 Update')", "  notify('🥳 ~~Repaint~~**Update**')"],
  ]) {
    test(`show ${before} → ${after} as ${expected}`, () => {
      // Given one approved line
      const approved = [before];
      // When the author edits it
      const edits = approvalEdits(approved, [after], "example.ts");
      // Then Biff strikes out deletions and highlights additions
      expect(markedLine(after, edits)).toEqual(expected);
    });
  }

  test("an unrelated inserted word doesn't compete with a spelling correction", () => {
    // Given I approved one word
    const before = ["foo"];
    // When the author fixes the spelling and inserts another word
    const edits = approvalEdits(before, ["food", "other"], "example.ts");
    // Then only the second line is entirely new
    expect(edits).toEqual([
      { offset: 0, changes: [{ start: 3, end: 4, removed: "" }] },
      { offset: 1 },
    ]);
  });

  test("two insertions around a single word don't count as a word replacement", () => {
    // Given a line with a single value
    const before = ["x"];
    // When two long tokens surround it
    const edits = approvalEdits(before, ["12345x67890"], "example.ts");
    // Then the full rewrite stays unmarked
    expect(edits).toEqual([]);
  });

  test("a big rewrite doesn't get an overlay just because it preserves two words", () => {
    // Given a short instruction
    const before = ["Update the mounted rows."];
    // When the author adds a long explanation
    const edits = approvalEdits(
      before,
      ["Update the mounted rows and every previous version of the file in the history pane."],
      "guide.md",
    );
    // Then Biff keeps the regular diff
    expect(edits).toEqual([]);
  });

  test("Biff highlights changed phrases in a long GraphQL description", () => {
    // Given the approved description on an input field
    const before = '  " Omit for every book title listed in the catalogs "';
    // When the author clarifies which listings count
    const after =
      '  " Omit it to get every book title with an active listing in any of the catalogs "';
    const edits = approvalEdits([before], [after], "schema.graphql");
    // Then whole phrases change without striking the words in between
    expect(markedLine(after, edits)).toEqual(
      '  " Omit ~~for~~**it to get** every book title ~~listed~~**with an active listing** in **any of **the catalogs "',
    );
  });

  test("a Markdown rewrite can move words across lines without marking them changed", () => {
    // Given a paragraph with a hard wrap
    const before = ["An optional backsplash made of the same slab, and an", "optional hood.", ""];
    // When shortening the phrase pulls a word onto the first line
    const after = ["An optional backsplash in the same slab, and an optional", "hood.", ""];
    const edits = approvalEdits(before, after, "guide.md");
    // Then only the replacement gets an inline mark
    expect(edits).toEqual([{ offset: 0, changes: [{ start: 23, end: 25, removed: "made of" }] }]);
  });

  test("a phrase spanning two current rows strikes the old phrase only once", () => {
    // Given a short approved sentence
    const before = ["Each option includes a small slab in the price."];
    // When the replacement wraps onto an indented second row
    const after = ["Each option includes a large", "  white slab in the price."];
    const edits = approvalEdits(before, after, "guide.md");
    // Then each highlight uses its own row's columns
    expect(edits).toEqual([
      { offset: 0, changes: [{ start: 23, end: 28, removed: "small" }] },
      { offset: 1, changes: [{ start: 2, end: 7, removed: "" }] },
    ]);
  });

  test("a Markdown code fence still rejects a deleted guard", () => {
    // Given a code sample in a document
    const before = ["```ts", "if (!valid) return;", "save(input);", "```"];
    // When the guard disappears
    const edits = approvalEdits(before, ["```ts", "save(input);", "```"], "guide.md");
    // Then the viewer falls back to the ordinary diff
    expect(edits).toEqual([]);
  });

  test("removing a final sentence puts its strike before the blank separator", () => {
    // Given the blank line belongs to the paragraph's hunk
    const before = ["The price includes the slab.", "It also includes delivery.", ""];
    // When only the first sentence remains
    const edits = approvalEdits(before, ["The price includes the slab.", ""], "guide.md");
    // Then the old sentence is still visible on a row with text
    expect(edits).toEqual([
      { offset: 0, changes: [{ start: 28, end: 28, removed: " It also includes delivery." }] },
    ]);
  });

  test("a GraphQL field between two descriptions isn't a paragraph", () => {
    // Given two fields with block descriptions
    const before = [
      '"""',
      "First",
      '"""',
      "first: ID",
      "other: ID",
      "third: ID",
      '"""',
      "Last",
      '"""',
    ];
    // When a rewrite removes one of the fields
    const after = ['"""', "First", '"""', "first: ID!", "third: ID!", '"""', "Last", '"""'];
    // Then prose comparison cannot hide the missing row
    expect(approvalEdits(before, after, "schema.graphql")).toEqual([]);
  });

  test("a phrase can identify prose even when no line has four words", () => {
    // Given a sentence wrapped every three words
    const before = ["The price includes", "a small slab", "for each kitchen."];
    // When the author changes one word and moves both breaks
    const after = ["The price", "includes a large", "slab for each", "kitchen."];
    // Then only the adjective changes on the second row
    expect(approvalEdits(before, after, "guide.md")).toEqual([
      { offset: 1, changes: [{ start: 11, end: 16, removed: "small" }] },
    ]);
  });

  test("editing a JSDoc paragraph highlights the new wording without moving the stars", () => {
    // Given I approved a function and its documentation
    const before = [
      "/**",
      " * The modal matches each offering by generic location and name. Each offering has its",
      " * own rooms, so both match the same faucet.",
      " */",
      "export function compare() {}",
    ];
    // When adding a third field pushes two words onto the next line
    const after = [
      "/**",
      " * The modal matches each offering by generic location, name and options. Each offering",
      " * has its own rooms, so both match the same faucet.",
      " */",
      "export function compare() {}",
    ];
    // Then the diff strikes " and" and highlights the comma and "and options"
    expect(approvalEdits(before, after, "example.ts")).toEqual([
      {
        offset: 1,
        changes: [
          { start: 54, end: 55, removed: " and" },
          { start: 61, end: 72, removed: "" },
        ],
      },
    ]);
  });

  test("rewrapping a line comment without changing the words leaves no marks", () => {
    // Given the approved hunk includes a blank line after the comment
    const before = ["// The price includes a slab", "// for each kitchen.", ""];
    // When the author moves the line break
    const after = ["// The price includes", "// a slab for each kitchen.", ""];
    // Then neither copy of // counts as an edit
    expect(approvalEdits(before, after, "example.ts")).toEqual([]);
  });

  test("a replacement spanning two line comments skips both the old and new prefixes", () => {
    // Given the approved phrase wraps between "small" and "gray"
    const before = ["  // Each option includes a small", "  // gray slab in the price."];
    // When the replacement wraps between "large" and "white"
    const after = ["  // Each option includes a large", "  // white slab in the price."];
    // Then the strike reads "small gray" once and the second highlight starts at "white"
    expect(approvalEdits(before, after, "example.ts")).toEqual([
      { offset: 0, changes: [{ start: 28, end: 33, removed: "small gray" }] },
      { offset: 1, changes: [{ start: 5, end: 10, removed: "" }] },
    ]);
  });

  test("a literal asterisk in a rewrapped comment still gets a strike", () => {
    // Given the comment describes a product
    const before = [" * The total for each room is a * b", " * before the discount."];
    // When the author changes the formula and moves the line break
    const after = [" * The total for each room", " * is a + b before the discount."];
    // Then only the operator changes
    expect(approvalEdits(before, after, "example.ts")).toEqual([
      { offset: 1, changes: [{ start: 8, end: 9, removed: "*" }] },
    ]);
  });

  test("uncommenting a line still strikes the removed slashes", () => {
    // Given I approved a commented-out statement
    const before = ["// return item instanceof Book"];
    // When the author removes the comment marker
    const after = ["return item instanceof Book"];
    // Then the reader sees the removed prefix
    expect(approvalEdits(before, after, "example.ts")).toEqual([
      { offset: 0, changes: [{ start: 0, end: 0, removed: "// " }] },
    ]);
  });

  test("merging two Markdown list items strikes the removed bullet", () => {
    // Given I approved a list with two items
    const before = ["* The price includes the slab.", "* Delivery costs extra."];
    // When the author combines them
    const after = ["* The price includes the slab. Delivery costs extra."];
    // Then the second star is part of the Markdown, not a comment prefix
    expect(approvalEdits(before, after, "guide.md")).toEqual([
      { offset: 0, changes: [{ start: 31, end: 31, removed: "* " }] },
    ]);
  });
});

/** Show strikes and highlights in Markdown so the examples read like the diff. */
function markedLine(line: string, edits: ReturnType<typeof approvalEdits>) {
  let result = "";
  let column = 0;
  for (const change of edits[0]?.changes ?? []) {
    result += line.slice(column, change.start);
    if (change.removed) result += `~~${change.removed}~~`;
    if (change.end > change.start) result += `**${line.slice(change.start, change.end)}**`;
    column = change.end;
  }
  return result + line.slice(column);
}
