import { describe, expect, test } from "bun:test";
import { approvalEdits } from "../../../src/client/progress/approvalEdits";

describe("approvalEdits", () => {
  test("a replacement shows the old and new digit", () => {
    // Given I approved three retries
    const before = ["retries: 3,"];
    // When the author raises the limit
    const edits = approvalEdits(before, ["retries: 5,"]);
    // Then only the 5 gets a highlight, preceded by a struck 3
    expect(edits).toEqual([{ offset: 0, changes: [{ start: 9, end: 10, removed: "3" }] }]);
  });

  test("removing a negation still leaves a visible strike", () => {
    // Given I approved a guard
    const before = ["if (!valid) return;"];
    // When the agent inverts it
    const edits = approvalEdits(before, ["if (valid) return;"]);
    // Then the removed operator appears just before valid
    expect(edits).toEqual([{ offset: 0, changes: [{ start: 4, end: 4, removed: "!" }] }]);
  });

  test("new parameters don't strike unchanged text", () => {
    // Given a call with one argument
    const before = ["save(input);"];
    // When a second argument appears
    const edits = approvalEdits(before, ["save(input, force);"]);
    // Then only the new argument gets a highlight
    expect(edits).toEqual([{ offset: 0, changes: [{ start: 10, end: 17, removed: "" }] }]);
  });

  test("a trailing character can disappear after a surrogate pair", () => {
    // Given a line with a two-unit emoji
    const before = ["notify('🥳');"];
    // When the author removes the semicolon
    const edits = approvalEdits(before, ["notify('🥳')"]);
    // Then the strike lands at the DOM end offset
    expect(edits).toEqual([{ offset: 0, changes: [{ start: 12, end: 12, removed: ";" }] }]);
  });

  test("two edits on one line use the current columns", () => {
    // Given I approved two settings
    const before = ["set(10, 20);"];
    // When both values shrink
    const edits = approvalEdits(before, ["set(1, 2);"]);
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
    const edits = approvalEdits(before, ["start();", "check();", "finish();", "save();", "log();"]);
    // Then only the three extra rows are new
    expect(edits).toEqual([{ offset: 1 }, { offset: 3 }, { offset: 4 }]);
  });

  test("independent edits survive a change of indentation", () => {
    // Given three approved lines
    const before = ["x = 1;", "unchanged();", "y = 2;"];
    // When the block moves inside a conditional and two values change
    const edits = approvalEdits(before, ["  x = 3;", "  unchanged();", "  y = 4;"]);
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
    const edits = approvalEdits(before, ["retries: 5,", "backoff: true,"]);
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
      const edits = approvalEdits(before, [...newLines]);
      // Then the reader sees the normal diff
      expect(edits).toEqual([]);
    });
  }

  test("a new line before a replacement shifts the highlight to the edited line", () => {
    // Given I approved the retry limit
    const before = ["start();", "retries: 3,"];
    // When a push inserts a setting before the new limit
    const edits = approvalEdits(before, ["start();", "backoff: true,", "retries: 5,"]);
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
    const edits = approvalEdits(before, ["retries: 5,", "timeout: 6,"]);
    // Then each line strikes its previous value
    expect(edits).toEqual([
      { offset: 0, changes: [{ start: 9, end: 10, removed: "3" }] },
      { offset: 1, changes: [{ start: 9, end: 10, removed: "4" }] },
    ]);
  });
});
