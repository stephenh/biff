import type { Locator } from "@playwright/test";
import { withoutPublicationMarker } from "../../../src/server/github/publicationMarkers";
import { expect, test, type Biff } from "../support/server";

const alias = "example/project/42";

test.describe("Rephrase comments", () => {
  test.use({ viewport: { width: 1600, height: 1100 }, reducedMotion: "reduce" });

  test("r c unwraps a line-comment paragraph that extends outside the hunk into a new comment", async ({
    page,
    biff,
  }) => {
    // Given a PR whose changed line ends a six-line `//` comment extending outside the hunk
    const before = [
      "// Line one outside the hunk",
      "// line two outside the hunk",
      "// line three in context",
      "// line four in context",
      "// line five in context",
      "// old closing words.",
      "export const count = 1;",
      "",
    ].join("\n");
    const after = before.replace("// old closing words.", "// new closing words.");
    await biff.fakes.pullRequests.create.mutate({
      alias,
      files: { "src/notes.ts": { before, after } },
    });
    await page.goto(`/pr/${alias}`);
    await page.locator('[data-content] > [data-line="6"][data-biff-focused]').waitFor();

    // When the reader presses r c and posts the comment after tweaking it
    await page.keyboard.press("r");
    await page.keyboard.press("c");
    const composer = page.getByLabel("Inline comment", { exact: true });
    await expect(composer).toHaveValue(
      "Rephrase as:\n\nLine one outside the hunk line two outside the hunk line three in context line four in context line five in context new closing words.",
    );
    await composer.fill("Rephrase as:\n\nKeep the count positive.");
    await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();
    await page.getByRole("dialog").waitFor({ state: "detached" });

    // Then GitHub receives the new comment on the focused line
    await expect
      .poll(() => publishedInline(biff))
      .toEqual([
        {
          path: "src/notes.ts",
          line: 6,
          side: "RIGHT",
          body: "Rephrase as:\n\nKeep the count positive.",
        },
      ]);
  });

  test("r s extracts only the sentence touching the focused line", async ({ page, biff }) => {
    // Given a multi-sentence `//` comment where the second sentence wraps across lines 2 and 3
    const after = [
      "// First sentence stays out.",
      "// Second sentence starts here",
      "// and finishes on line three.",
      "// Third sentence stays out too.",
      "",
    ].join("\n");
    await biff.fakes.pullRequests.create.mutate({
      alias,
      files: { "src/notes.ts": { before: "", after } },
    });
    await page.goto(`/pr/${alias}`);
    await page.locator('[data-content] > [data-line="1"][data-biff-focused]').waitFor();
    await page.keyboard.press("j");

    // When the reader presses r s on line 2
    await page.keyboard.press("r");
    await page.keyboard.press("s");

    // Then the composer prefills only the unwrapped second sentence
    await expect(page.getByLabel("Inline comment", { exact: true })).toHaveValue(
      "Rephrase as:\n\nSecond sentence starts here and finishes on line three.",
    );
  });

  test("r l extracts only the focused line without switching files", async ({ page, biff }) => {
    // Given a two-file PR with a multi-line `//` comment in the first file
    await biff.fakes.pullRequests.create.mutate({
      alias,
      files: {
        "src/first.ts": { before: "", after: "// First line.\n// Second line.\n" },
        "src/second.ts": { before: "", after: "export const other = 1;\n" },
      },
    });
    await page.goto(`/pr/${alias}`);
    await page.locator('[data-content] > [data-line="1"][data-biff-focused]').waitFor();

    // When the reader presses r l on line 1
    await page.keyboard.press("r");
    await page.keyboard.press("l");

    // Then the composer opens on the first file with only line 1
    await expect(page.getByLabel("Inline comment", { exact: true })).toHaveValue(
      "Rephrase as:\n\nFirst line.",
    );
  });

  test("r c isolates one wrapped bullet item instead of the whole bullet list", async ({
    page,
    biff,
  }) => {
    // Given a `//` comment with an intro line and two bullet items
    const after = [
      "// Handle the request:",
      "// - check permissions first",
      "//   and reject anonymous callers",
      "// - load the record",
      "",
    ].join("\n");
    await biff.fakes.pullRequests.create.mutate({
      alias,
      files: { "src/notes.ts": { before: "", after } },
    });
    await page.goto(`/pr/${alias}`);
    await page.locator('[data-content] > [data-line="1"][data-biff-focused]').waitFor();
    await page.keyboard.press("j");

    // When the reader presses r c on the first bullet item
    await page.keyboard.press("r");
    await page.keyboard.press("c");

    // Then the composer prefills only that bullet item unwrapped
    await expect(page.getByLabel("Inline comment", { exact: true })).toHaveValue(
      "Rephrase as:\n\n- check permissions first and reject anonymous callers",
    );
  });

  test("r c opens a new rephrase thread even when an existing thread is already on that line", async ({
    page,
    biff,
  }) => {
    // Given a JSDoc comment with an existing GitHub thread on its opening `/**` line
    const after = [
      "/**",
      " * First summary line",
      " * second summary line.",
      " *",
      " * Second paragraph stays separate.",
      " */",
      "export function run() {}",
      "",
    ].join("\n");
    await biff.fakes.pullRequests.create.mutate({
      alias,
      files: { "src/notes.ts": { before: "", after } },
    });
    await biff.fakes.comments.create.mutate({
      alias,
      author: "reviewer",
      path: "src/notes.ts",
      line: 1,
      body: "Existing thread on this line.",
    });
    await page.goto(`/pr/${alias}`);
    await page.getByRole("button", { name: "1 comment on line 1", exact: true }).waitFor();
    await page.locator('[data-content] > [data-line="1"][data-biff-focused]').waitFor();

    // When the reader presses r c on the `/**` opener and posts the comment
    await page.keyboard.press("r");
    await page.keyboard.press("c");
    const composer = page.getByLabel("Inline comment", { exact: true });
    await expect(composer).toHaveValue("Rephrase as:\n\nFirst summary line second summary line.");
    await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();
    await page.getByRole("dialog").waitFor({ state: "detached" });

    // Then GitHub receives a new root thread instead of a reply to the existing thread
    await expect
      .poll(() => publishedInline(biff))
      .toEqual([
        {
          path: "src/notes.ts",
          line: 1,
          side: "RIGHT",
          body: "Rephrase as:\n\nFirst summary line second summary line.",
        },
      ]);
  });

  test("bare r uses the active text selection immediately, strips `//` prefixes, and anchors to the selection's end line", async ({
    page,
    biff,
  }) => {
    // Given a PR with two `//` comment blocks
    const after = [
      "// First block line one.",
      "const a = 1;",
      "// Second block starts here",
      "// and finishes on line four.",
      "const b = 2;",
      "",
    ].join("\n");
    await biff.fakes.pullRequests.create.mutate({
      alias,
      files: { "src/notes.ts": { before: "", after } },
    });
    await page.goto(`/pr/${alias}`);
    await page.locator('[data-content] > [data-line="1"][data-biff-focused]').waitFor();

    // When the reader selects text across lines 3 and 4, presses r, and posts the comment
    const line3 = page.locator('[data-content] > [data-line="3"]');
    const line4 = page.locator('[data-content] > [data-line="4"]');
    const start = await wordPoint(line3, "Second", "start");
    const end = await wordPoint(line4, "four.", "end");
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(end.x, end.y, { steps: 10 });
    await page.mouse.up();
    await page.keyboard.press("r");
    await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();
    await page.getByRole("dialog").waitFor({ state: "detached" });

    // Then GitHub receives the unwrapped selection without `//` markers on line 4
    await expect
      .poll(() => publishedInline(biff))
      .toEqual([
        {
          path: "src/notes.ts",
          line: 4,
          side: "RIGHT",
          body: "Rephrase as:\n\nSecond block starts here and finishes on line four.",
        },
      ]);
  });

  test("bare r clears the text selection so a later r c uses the focused line", async ({
    page,
    biff,
  }) => {
    // Given a reader who started a rephrase comment from a selection on line 3 and closed it
    const after = ["// First line.", "const a = 1;", "// Selected line.", ""].join("\n");
    await biff.fakes.pullRequests.create.mutate({
      alias,
      files: { "src/notes.ts": { before: "", after } },
    });
    await page.goto(`/pr/${alias}`);
    await page.locator('[data-content] > [data-line="1"][data-biff-focused]').waitFor();
    const line3 = page.locator('[data-content] > [data-line="3"]');
    const start = await wordPoint(line3, "Selected", "start");
    const end = await wordPoint(line3, "line.", "end");
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(end.x, end.y, { steps: 10 });
    await page.mouse.up();
    await page.keyboard.press("r");
    await page.getByLabel("Inline comment", { exact: true }).waitFor();
    await page.keyboard.press("Escape");

    // When the reader presses r c
    await page.keyboard.press("r");
    await page.keyboard.press("c");

    // Then the composer prefills the focused first line instead of the old selection
    await expect(page.getByLabel("Inline comment", { exact: true })).toHaveValue(
      "Rephrase as:\n\nFirst line.",
    );
  });

  test("r keeps a triple-clicked context line on the new side above a deletion", async ({
    page,
    biff,
  }) => {
    // Given an unchanged context comment directly above a deleted line with deletions visible
    const before = ["// Context comment.", "const removed = 1;", "const kept = 2;", ""].join("\n");
    const after = ["// Context comment.", "const added = 1;", "const kept = 2;", ""].join("\n");
    await biff.fakes.pullRequests.create.mutate({
      alias,
      files: { "src/notes.ts": { before, after } },
    });
    await page.goto(`/pr/${alias}`);
    await page.locator("[data-biff-focused]").waitFor();
    await page.keyboard.press("d");
    const contextRow = page.locator('[data-content] > [data-line="1"][data-line-type="context"]');
    await contextRow.waitFor();

    // When the reader triple-clicks the context line, presses r, and posts the comment
    const point = await wordPoint(contextRow, "Context", "start");
    await page.mouse.click(point.x, point.y, { clickCount: 3 });
    await page.keyboard.press("r");
    await page.getByRole("button", { name: "Post to GitHub", exact: true }).click();
    await page.getByRole("dialog").waitFor({ state: "detached" });

    // Then the comment anchors to the RIGHT side of line 1
    await expect
      .poll(() => publishedInline(biff))
      .toEqual([
        {
          path: "src/notes.ts",
          line: 1,
          side: "RIGHT",
          body: "Rephrase as:\n\nContext comment.",
        },
      ]);
  });

  test("sending an unedited rephrase prompt to Ask AI leaves the thread reply box empty", async ({
    page,
    biff,
  }) => {
    // Given a PR with a `//` comment line
    await biff.fakes.pullRequests.create.mutate({
      alias,
      files: { "src/notes.ts": { before: "", after: "// Original comment.\n" } },
    });
    await page.goto(`/pr/${alias}`);
    await page.locator('[data-content] > [data-line="1"][data-biff-focused]').waitFor();

    // When the reader presses r c and sends the prefilled prompt directly to Ask AI
    await page.keyboard.press("r");
    await page.keyboard.press("c");
    await page.getByRole("button", { name: "Ask AI", exact: true }).click();
    await page.getByText("Claude's answer", { exact: true }).waitFor();

    // Then the opened AI thread's reply composer is empty
    await expect(page.getByLabel("AI question", { exact: true })).toHaveValue("");
  });

  test("clearing a rephrase prompt and clicking Ask AI opens an empty private composer", async ({
    page,
    biff,
  }) => {
    // Given a PR with a `//` comment line
    await biff.fakes.pullRequests.create.mutate({
      alias,
      files: { "src/notes.ts": { before: "", after: "// Original comment.\n" } },
    });
    await page.goto(`/pr/${alias}`);
    await page.locator('[data-content] > [data-line="1"][data-biff-focused]').waitFor();

    // When the reader presses r c, clears the prefilled text, and switches to Ask AI
    await page.keyboard.press("r");
    await page.keyboard.press("c");
    await page.getByLabel("Inline comment", { exact: true }).fill("");
    await page.getByRole("button", { name: "Ask AI", exact: true }).click();

    // Then the private AI composer opens empty
    await expect(page.getByLabel("AI question", { exact: true })).toHaveValue("");
  });

  test("r c preserves an existing unsent draft on the focused line", async ({ page, biff }) => {
    // Given an unsent draft on a `//` comment line
    await biff.fakes.pullRequests.create.mutate({
      alias,
      files: { "src/notes.ts": { before: "", after: "// Original comment.\n" } },
    });
    await page.goto(`/pr/${alias}`);
    await page.locator('[data-content] > [data-line="1"][data-biff-focused]').waitFor();
    await page.keyboard.press("c");
    await page.getByLabel("Inline comment", { exact: true }).fill("My work-in-progress note.");
    await page.keyboard.press("Escape");

    // When the reader presses r c on that same line
    await page.keyboard.press("r");
    await page.keyboard.press("c");

    // Then the existing draft stays intact
    await expect(page.getByLabel("Inline comment", { exact: true })).toHaveValue(
      "My work-in-progress note.",
    );
  });
});

/** Read all root inline comments published to GitHub, without Biff's hidden receipt markers. */
async function publishedInline(biff: Biff) {
  const github = await biff.fakes.pullRequests.read.query({ alias });
  return github.published.inline
    .filter((entry) => entry.in_reply_to_id === undefined)
    .map((entry) => ({
      path: entry.path,
      line: entry.line,
      side: entry.side,
      body: withoutPublicationMarker(entry.body),
    }));
}

/** Find the viewport coordinates of a word's start or end inside a rendered source row. */
async function wordPoint(row: Locator, word: string, edge: "start" | "end") {
  return row.evaluate(
    (element, options) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        const start = node.textContent!.indexOf(options.word);
        if (start < 0) continue;
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + options.word.length);
        const bounds = range.getBoundingClientRect();
        return {
          x: options.edge === "start" ? bounds.left + 1 : bounds.right - 1,
          y: bounds.top + bounds.height / 2,
        };
      }
      throw new Error(`Missing word ${options.word}`);
    },
    { word, edge },
  );
}
