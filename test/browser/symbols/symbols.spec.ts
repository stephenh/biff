import type { Locator, Page } from "@playwright/test";
import { createTwoFilesPatch } from "diff";
import { activity } from "../fixtures/activity";
import { holdRequests } from "../support/requests";
import { expect, test, type Biff } from "../support/server";

test.describe("Review symbols", () => {
  test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });

  test("paints the first diff before starting symbol work", async ({ page, biff }) => {
    // Given a symbol request held indefinitely
    await createWorkingCopy(biff);
    await holdRequests(page, "review.symbols");
    const started = page.waitForRequest((request) => request.url().includes("/review.symbols"));
    // When the review opens and background indexing starts
    await page.goto("/workspaces/fixture");
    await started;
    // Then the initial source was already visible when the request went out
    expect(
      await page
        .locator("[data-content] > [data-line]")
        .filter({ hasText: "current call" })
        .isVisible(),
    ).toEqual(true);
  });

  test("file navigation works while symbol indexing is held", async ({ page, biff }) => {
    // Given a visible review with an unfinished symbol request
    await createWorkingCopy(biff);
    await holdRequests(page, "review.symbols");
    const started = page.waitForRequest((request) => request.url().includes("/review.symbols"));
    await page.goto("/workspaces/fixture");
    await started;
    // When the reader moves to another file
    await page.keyboard.press("l");
    // Then source navigation finishes without waiting for indexing
    await expect(page.getByLabel("Current file")).toHaveAttribute("title", "definitions.ts");
  });

  test("Ctrl+O can open while declarations are still indexing", async ({ page, biff }) => {
    // Given a held background index
    await createWorkingCopy(biff);
    await holdRequests(page, "review.symbols");
    const started = page.waitForRequest((request) => request.url().includes("/review.symbols"));
    await page.goto("/workspaces/fixture");
    await started;
    // When the reader opens symbol search
    await page.keyboard.press("Control+o");
    // Then the picker describes pending work instead of claiming no symbols exist
    await expect(
      page
        .getByRole("dialog", { name: "Find symbol", exact: true })
        .getByText("Indexing declarations…"),
    ).toBeVisible();
  });

  test("Ctrl+O fuzzy search reveals a declaration outside diff context", async ({ page, biff }) => {
    // Given a loaded declaration outside the changed hunks
    await createWorkingCopy(biff);
    await openSymbols(page);
    // When a fuzzy name is accepted
    await page.getByRole("combobox", { name: "Search symbols" }).fill("svRv");
    await page.getByRole("listbox", { name: "Symbols in this review" }).getByRole("option").click();
    // Then navigation expands the exact full-source line
    await expect(page.locator("[data-biff-focused]")).toHaveText("export function saveReview() {}");
  });

  test("Ctrl-click follows a function name mentioned in a comment", async ({ page, biff }) => {
    // Given an indexed comment mentioning a declaration in another file
    await createWorkingCopy(biff);
    await openSymbols(page);
    await page.keyboard.press("Escape");
    // When the whole identifier is Ctrl-clicked
    await clickWord(
      page,
      page.locator("[data-content] > [data-line]").filter({ hasText: "// saveReview helps" }),
      "saveReview",
    );
    // Then its declaration becomes the focused source line
    await expect(page.locator("[data-biff-focused]")).toHaveText("export function saveReview() {}");
  });

  test("Ctrl-click follows names inside strings", async ({ page, biff }) => {
    // Given an indexed identifier inside a string
    await createWorkingCopy(biff);
    await openSymbols(page);
    await page.keyboard.press("Escape");
    // When its name is Ctrl-clicked
    await clickWord(
      page,
      page
        .locator("[data-content] > [data-line]")
        .filter({ hasText: 'const example = "saveReview"' }),
      "saveReview",
    );
    // Then the matching declaration opens
    await expect(page.getByLabel("Current file")).toHaveAttribute("title", "definitions.ts");
  });

  test("holding Control highlights known names", async ({ page, biff }) => {
    // Given indexed source text
    await createWorkingCopy(biff);
    await openSymbols(page);
    await page.keyboard.press("Escape");
    // When Control is held
    await page.keyboard.down("Control");
    // Then known names have navigation highlights
    await expect.poll(() => symbolHighlights(page)).toBeGreaterThan(0);
    await page.screenshot({ path: test.info().outputPath("symbol-links.png") });
  });

  test("releasing Control clears navigation highlights", async ({ page, biff }) => {
    // Given visible navigation highlights while Control is held
    await createWorkingCopy(biff);
    await openSymbols(page);
    await page.keyboard.press("Escape");
    await page.keyboard.down("Control");
    await page.waitForFunction(() =>
      Array.from(CSS.highlights.entries()).some(
        (entry) => entry[0].startsWith("biff-symbols-") && entry[1].size > 0,
      ),
    );
    // When Control is released
    await page.keyboard.up("Control");
    // Then no modifier-only highlight remains
    await expect.poll(() => symbolHighlights(page)).toEqual(0);
  });

  test("ambiguous names open a declaration chooser instead of guessing", async ({ page, biff }) => {
    // Given two same-named definitions in this comparison
    await createWorkingCopy(biff, true);
    await openSymbols(page);
    await page.keyboard.press("Escape");
    // When a matching name is Ctrl-clicked
    await clickWord(
      page,
      page.locator("[data-content] > [data-line]").filter({ hasText: "// saveReview helps" }),
      "saveReview",
    );
    // Then both candidates are offered without including the base snapshot
    await expect(
      page.getByRole("dialog", { name: "Go to saveReview", exact: true }).getByRole("option"),
    ).toHaveCount(2);
  });

  test("Back returns to the clicked comment rather than the nearest changed hunk", async ({
    page,
    biff,
  }) => {
    // Given a comment-to-definition jump
    await createWorkingCopy(biff);
    await openSymbols(page);
    await page.keyboard.press("Escape");
    await clickWord(
      page,
      page.locator("[data-content] > [data-line]").filter({ hasText: "// saveReview helps" }),
      "saveReview",
    );
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "export function saveReview" })
      .waitFor();
    // When the reader returns
    await page.keyboard.press("Alt+ArrowLeft");
    // Then the original comment is focused
    await expect(page.locator("[data-biff-focused]")).toHaveText("// saveReview helps reviewers.");
  });

  test("base search uses old source coordinates independently of head", async ({ page, biff }) => {
    // Given head and base declarations on different lines
    await createWorkingCopy(biff);
    await openSymbols(page, "saveReview");
    // When searching the base snapshot
    await page.getByLabel("Symbol revision").selectOption("LEFT");
    await page.screenshot({ path: test.info().outputPath("symbol-picker.png") });
    // Then the option displays the base coordinate
    await expect(
      page.getByRole("listbox", { name: "Symbols in this review" }).getByRole("option"),
    ).toHaveText("saveReviewdefinitions.ts:45function");
  });

  test("an indexing failure remains retryable after closing the picker", async ({ page, biff }) => {
    // Given an incomplete index shown in the declaration picker
    await createWorkingCopy(biff);
    // And the viewer has loaded main.ts, the file it shows, before the symbol index reads it
    const symbols = await holdRequests(page, "review.symbols");
    const loaded = page.waitForResponse(
      (response) =>
        isContents(response.url()) && response.request().postDataJSON().path === "main.ts",
    );
    await page.goto("/workspaces/fixture");
    await loaded;
    // And then neither file can be read, so the index finds no declarations
    const failures = [];
    for (const path of ["main.ts", "definitions.ts"])
      failures.push(
        await biff.fakes.contentFailures.create.mutate({ path, message: "Source unavailable" }),
      );
    await symbols.release();
    await page.keyboard.press("Control+o");
    await page.getByText("Symbol index incomplete. Open Activity to retry.").waitFor();
    // And the picker is closed after its source recovers
    await page.keyboard.press("Escape");
    for (const failure of failures) await biff.fakes.contentFailures.delete.mutate(failure);
    // When the reader retries from the shell's existing Activity feedback
    await activity(page, "Activity: 1 operation needs attention").click();
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Control+o");
    // Then a usable declaration replaces the incomplete state
    await expect(
      page
        .getByRole("listbox", { name: "Symbols in this review" })
        .getByRole("option")
        .filter({ hasText: "saveReview" }),
    ).toHaveCount(1);
  });

  test("the symbol picker fits a narrow reading surface", async ({ page, biff }) => {
    // Given a phone-width review
    await createWorkingCopy(biff);
    await page.setViewportSize({ width: 390, height: 844 });
    // When symbol search opens
    await openSymbols(page);
    await page.screenshot({ path: test.info().outputPath("symbol-picker-mobile.png") });
    // Then the complete picker remains within the viewport
    await expect(page.getByRole("dialog", { name: "Find symbol", exact: true })).toBeInViewport({
      ratio: 1,
    });
  });

  test("moving within a known name does not repeatedly reset its hover feedback", async ({
    page,
    biff,
  }) => {
    // Given pointer feedback on a known name with Control held
    await createWorkingCopy(biff);
    await openSymbols(page);
    await page.keyboard.press("Escape");
    const point = await wordPoint(
      page.locator("[data-content] > [data-line]").filter({ hasText: "// saveReview helps" }),
      "saveReview",
    );
    await page.keyboard.down("Control");
    await page.mouse.move(point.x, point.y);
    const feedback = page.locator('[title="Go to saveReview · definitions.ts:46"]');
    await feedback.waitFor();
    // And a native observer records changes to that feedback
    await feedback.evaluate((element) => {
      element.setAttribute("data-symbol-hover-mutations", "0");
      new MutationObserver((records) => {
        element.setAttribute(
          "data-symbol-hover-mutations",
          String(Number(element.getAttribute("data-symbol-hover-mutations")) + records.length),
        );
      }).observe(element, { attributes: true, attributeFilter: ["title", "style"] });
    });
    // When the pointer moves inside the same identifier
    await page.mouse.move(point.x + 2, point.y, { steps: 8 });
    // Then its cursor and tooltip remain untouched instead of being removed and reapplied
    await expect(feedback).toHaveAttribute("data-symbol-hover-mutations", "0");
  });

  test("holding Control activates hover feedback without moving the pointer again", async ({
    page,
    biff,
  }) => {
    // Given a pointer already resting on a known identifier
    await createWorkingCopy(biff);
    await openSymbols(page);
    await page.keyboard.press("Escape");
    const point = await wordPoint(
      page.locator("[data-content] > [data-line]").filter({ hasText: "// saveReview helps" }),
      "saveReview",
    );
    await page.mouse.move(point.x, point.y);
    // When Control is pressed without another pointer event
    await page.keyboard.down("Control");
    // Then the current name immediately offers navigation
    await expect(page.locator('[title="Go to saveReview · definitions.ts:46"]')).toBeVisible();
  });

  test("progressive indexing retains active highlights while Control is held", async ({
    page,
    biff,
  }) => {
    // Given active navigation highlights while another file is still indexing
    await createWorkingCopy(biff);
    // The index reads main.ts first, so holding definitions.ts leaves only `example` indexed.
    const hold = await biff.fakes.contentHolds.create.mutate({ path: "definitions.ts" });
    await openSymbols(page);
    await page.keyboard.press("Escape");
    await page.keyboard.down("Control");
    await page.waitForFunction(() =>
      Array.from(CSS.highlights.entries()).some(
        (entry) => entry[0].startsWith("biff-symbols-") && entry[1].size > 0,
      ),
    );
    const original = await page.evaluateHandle(
      () =>
        Array.from(CSS.highlights.entries()).find((entry) =>
          entry[0].startsWith("biff-symbols-"),
        )![1],
    );
    // When definitions.ts finishes indexing, which adds its `saveReview` declaration
    await biff.fakes.contentHolds.delete.mutate(hold);
    await page.waitForFunction(() =>
      Array.from(CSS.highlights.entries()).some(
        (entry) =>
          entry[0].startsWith("biff-symbols-") &&
          Array.from(entry[1]).some((range) => range.toString() === "saveReview"),
      ),
    );
    // Then the active highlight layer is retained rather than removed and rebuilt from empty
    expect(
      await original.evaluate((highlight) =>
        Array.from(CSS.highlights.values()).includes(highlight),
      ),
    ).toEqual(true);
  });

  test("Left returns to the exact Ctrl-click origin", async ({ page, biff }) => {
    // Given a jump from a comment while the keyboard cursor is on another row
    await createWorkingCopy(biff);
    await openSymbols(page);
    await page.keyboard.press("Escape");
    await clickWord(
      page,
      page.locator("[data-content] > [data-line]").filter({ hasText: "// saveReview helps" }),
      "saveReview",
    );
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "export function saveReview" })
      .waitFor();
    // When the reader goes back with Left
    await page.keyboard.press("ArrowLeft");
    // Then the clicked comment, not the keyboard cursor, is restored
    await expect(page.locator("[data-biff-focused]")).toHaveText("// saveReview helps reviewers.");
  });

  test("Right restores the destination's latest reading coordinate", async ({ page, biff }) => {
    // Given a declaration jump followed by ordinary reading
    await createWorkingCopy(biff);
    await openSymbols(page, "saveReview");
    await page.keyboard.press("Enter");
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "export function saveReview" })
      .waitFor();
    await page.keyboard.press("k");
    await page.locator("[data-biff-focused]").filter({ hasText: "// context 42" }).waitFor();
    // When the reader goes back and then forward
    await page.keyboard.press("ArrowLeft");
    await page.locator("[data-biff-focused]").filter({ hasText: "current call" }).waitFor();
    await page.keyboard.press("ArrowRight");
    // Then Forward returns to the last-read line, not just the declaration anchor
    await expect(page.locator("[data-biff-focused]")).toHaveText("// context 42");
  });

  test("local movement after Back preserves Forward", async ({ page, biff }) => {
    // Given a declaration jump followed by Back
    await createWorkingCopy(biff);
    await openSymbols(page, "saveReview");
    await page.keyboard.press("Enter");
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "export function saveReview" })
      .waitFor();
    await page.keyboard.press("ArrowLeft");
    await page.locator("[data-biff-focused]").filter({ hasText: "current call" }).waitFor();
    // When the reader moves locally before going forward
    await page.keyboard.press("j");
    await page.locator("[data-biff-focused]").filter({ hasText: "// saveReview helps" }).waitFor();
    await page.keyboard.press("ArrowRight");
    // Then the original forward destination is still available
    await expect(page.locator("[data-biff-focused]")).toHaveText("export function saveReview() {}");
  });

  test("same-file jumps participate in browser Back and Forward", async ({ page, biff }) => {
    // Given a same-file declaration selected from an ambiguous Ctrl-click
    await createWorkingCopy(biff, true);
    await openSymbols(page);
    await page.keyboard.press("Escape");
    await clickWord(
      page,
      page.locator("[data-content] > [data-line]").filter({ hasText: "// saveReview helps" }),
      "saveReview",
    );
    await page.getByRole("option").filter({ hasText: "main.ts:4" }).click();
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "function saveReview() {}" })
      .waitFor();
    // When native browser Back and Forward traverse entries with the same pathname
    await page.goBack();
    await page.locator("[data-biff-focused]").filter({ hasText: "// saveReview helps" }).waitFor();
    await page.goForward();
    // Then the destination line is restored without needing a pathname change
    await expect(page.locator("[data-biff-focused]")).toHaveText("function saveReview() {}");
  });

  test("a new jump after Back discards the old forward branch", async ({ page, biff }) => {
    // Given a cross-file jump followed by Back
    await createWorkingCopy(biff, true);
    await openSymbols(page);
    await page.getByRole("option").filter({ hasText: "definitions.ts:46" }).click();
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "export function saveReview" })
      .waitFor();
    await page.keyboard.press("ArrowLeft");
    await page.locator("[data-biff-focused]").filter({ hasText: "current call" }).waitFor();
    // When the reader takes a new, same-file jump and tries Forward
    await clickWord(
      page,
      page.locator("[data-content] > [data-line]").filter({ hasText: "// saveReview helps" }),
      "saveReview",
    );
    await page.getByRole("option").filter({ hasText: "main.ts:4" }).click();
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "function saveReview() {}" })
      .waitFor();
    await page.goForward();
    // Then the discarded cross-file destination cannot be revisited
    await expect(page.getByLabel("Current file")).toHaveAttribute("title", "main.ts");
  });

  test("jumps publish a side-aware line anchor", async ({ page, biff }) => {
    // Given base declarations are selected
    await createWorkingCopy(biff);
    await openSymbols(page, "saveReview");
    await page.getByLabel("Symbol revision").selectOption("LEFT");
    // When the old-side declaration is accepted
    await page.keyboard.press("Enter");
    // Then its URL identifies both the file and old-side source coordinate
    await expect(page).toHaveURL("/workspaces/fixture/f/definitions.ts#L45");
  });

  test("an explicit line URL wins over a previously saved cursor", async ({ page, biff }) => {
    // Given a saved reading cursor at the declaration
    await createWorkingCopy(biff);
    await openSymbols(page, "saveReview");
    await page.keyboard.press("Enter");
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "export function saveReview" })
      .waitFor();
    // When an explicit old-side source URL is opened
    await page.goto("/workspaces/fixture/f/definitions.ts#L1");
    // Then the old-side declaration is selected rather than the saved new-side row
    await expect(page.locator("[data-biff-focused]")).toHaveText('const label = "before";');
  });

  test("Back remains usable while destination source is held", async ({ page, biff }) => {
    // Given a destination whose full source cannot finish loading yet
    await createWorkingCopy(biff);
    const requested = page.waitForRequest(
      (request) => isContents(request.url()) && request.postDataJSON().path === "definitions.ts",
    );
    const held = await holdRequests(
      page,
      "workingCopies.contents",
      (input) => input.path === "definitions.ts",
    );
    await openSymbols(page, "saveReview");
    // When a declaration jump starts loading and the reader returns before it finishes
    await page.keyboard.press("Enter");
    await requested;
    await page.keyboard.press("ArrowLeft");
    await page.locator("[data-biff-focused]").filter({ hasText: "current call" }).waitFor();
    const response = page.waitForResponse(
      (response) =>
        isContents(response.url()) && response.request().postDataJSON().path === "definitions.ts",
    );
    await held.release();
    await response;
    // Then late source hydration cannot steal focus back to the destination
    await expect(page.locator("[data-biff-focused]")).toHaveText("saveReview(); // current call");
  });

  test("reading after a jump keeps the shareable anchor unchanged", async ({ page, biff }) => {
    // Given a declaration checkpoint
    await createWorkingCopy(biff);
    await openSymbols(page, "saveReview");
    await page.keyboard.press("Enter");
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "export function saveReview" })
      .waitFor();
    const url = page.url();
    // When the reader moves away from the declaration
    await page.keyboard.press("k");
    await page.locator("[data-biff-focused]").filter({ hasText: "// context 42" }).waitFor();
    // Then only the in-memory coordinate changes, not the URL anchor
    await expect(page).toHaveURL(url);
  });

  test("Ctrl-clicking a private method name does not jump to its public namesake", async ({
    page,
    biff,
  }) => {
    // Given indexed public and private methods with the same identifier stem
    await openPrivateSymbols(page, biff);
    // When the identifier letters in a private call are Ctrl-clicked
    await clickWord(page, page.locator('[data-content] > [data-line="2"]'), "foo");
    // Then navigation keeps the hash prefix and selects the private declaration
    await expect(page.locator("[data-biff-focused]")).toHaveText("  #foo() { return 1; }");
  });

  test("the private-name hash is also a Ctrl-click target", async ({ page, biff }) => {
    // Given an indexed private method
    await openPrivateSymbols(page, biff);
    // When the hash character itself is Ctrl-clicked
    await clickWord(page, page.locator('[data-content] > [data-line="2"]'), "#");
    // Then the whole private identifier resolves to its declaration
    await expect(page.locator("[data-biff-focused]")).toHaveText("  #foo() { return 1; }");
  });

  test("public calls stay distinct from private calls", async ({ page, biff }) => {
    // Given indexed public and private methods with the same identifier stem
    await openPrivateSymbols(page, biff);
    // When a public call is Ctrl-clicked
    await clickWord(page, page.locator('[data-content] > [data-line="3"]'), "foo");
    // Then only the public declaration is selected
    await expect(page.locator("[data-biff-focused]")).toHaveText("  foo() { return 2; }");
  });

  test("private reference highlights include the complete hash-prefixed name", async ({
    page,
    biff,
  }) => {
    // Given a private reference and its indexed declaration
    await openPrivateSymbols(page, biff);
    // When the navigation modifier is held
    await page.keyboard.down("Control");
    // Then the prepared source range includes the hash, not just the public-name suffix
    await expect
      .poll(() =>
        page.evaluate(() =>
          Array.from(CSS.highlights.entries())
            .filter((entry) => entry[0].startsWith("biff-symbols-"))
            .flatMap((entry) => Array.from(entry[1]))
            .filter(
              (range) =>
                range.startContainer.parentElement
                  ?.closest("[data-line]")
                  ?.getAttribute("data-line") === "2",
            )
            .map((range) => range.toString())
            // Line 2 also declares `run`, which is a known name too.
            .filter((name) => name.includes("foo")),
        ),
      )
      .toEqual(["#foo"]);
    await page.screenshot({ path: test.info().outputPath("private-symbol-links.png") });
  });

  test("a private call cannot fall back to an indexed public namesake", async ({ page, biff }) => {
    // Given only the public method is available in the index
    await openPrivateSymbols(page, biff, false);
    // When the private call is Ctrl-clicked
    await clickWord(page, page.locator('[data-content] > [data-line="2"]'), "foo");
    // Then no declaration jump occurs
    await expect(page.locator("[data-biff-focused]")).toHaveText("class Example {");
  });

  test("ordinary double-click selection does not adopt symbol-specific tokenization", async ({
    page,
    biff,
  }) => {
    // Given a private call in readable source
    await openPrivateSymbols(page, biff);
    const point = await wordPoint(page.locator('[data-content] > [data-line="2"]'), "foo");
    // When the name is double-clicked without a navigation modifier
    await page.mouse.dblclick(point.x, point.y);
    // Then existing word selection still selects the identifier letters without the hash
    expect(await page.evaluate(() => window.getSelection()!.toString())).toEqual("foo");
  });
});

/**
 * Open a JavaScript class with public and private methods named `foo`, then close the picker.
 *
 * Without `includePrivate`, the class calls `this.#foo()` but doesn't declare it, so the index
 * has only the public `foo`.
 */
async function openPrivateSymbols(page: Page, biff: Biff, includePrivate = true): Promise<void> {
  const source = [
    "class Example {",
    "  run() { this.#foo(); }",
    "  publicCall() { this.foo(); }",
    ...(includePrivate ? ["  #foo() { return 1; }"] : []),
    "  foo() { return 2; }",
    "}",
    "",
  ].join("\n");
  await biff.fakes.workingCopies.create.mutate({
    id: "fixture",
    description: "Private symbols fixture",
    files: { "example.js": { before: "", after: source } },
    patch: createTwoFilesPatch("example.js", "example.js", "", source),
  });
  await openSymbols(page);
  await page.keyboard.press("Escape");
  await page.evaluate(() => document.fonts.ready);
}

/**
 * Register the `fixture` working copy: `main.ts` calls and mentions `saveReview`, and
 * `definitions.ts` declares it on line 46, or 45 at the base.
 *
 * With `ambiguous`, `main.ts` also declares its own `saveReview` on line 4.
 */
async function createWorkingCopy(biff: Biff, ambiguous = false): Promise<void> {
  const oldMain =
    'saveReview(); // previous call\n// saveReview helps reviewers.\nconst example = "saveReview";\n';
  const newMain =
    'saveReview(); // current call\n// saveReview helps reviewers.\nconst example = "saveReview";\n' +
    (ambiguous ? "function saveReview() {}\n" : "");
  const oldDefinitions = [
    'const label = "before";',
    ...Array.from({ length: 43 }, (_, index) => `// context ${index}`),
    "export function saveReview() {}",
    "",
  ].join("\n");
  const newDefinitions = [
    'const label = "after";',
    "",
    ...Array.from({ length: 43 }, (_, index) => `// context ${index}`),
    "export function saveReview() {}",
    "",
  ].join("\n");
  await biff.fakes.workingCopies.create.mutate({
    id: "fixture",
    description: "Symbol fixture",
    files: {
      "main.ts": { before: oldMain, after: newMain },
      "definitions.ts": { before: oldDefinitions, after: newDefinitions },
    },
    patch:
      createTwoFilesPatch("main.ts", "main.ts", oldMain, newMain, "", "", { context: 2 }) +
      createTwoFilesPatch(
        "definitions.ts",
        "definitions.ts",
        oldDefinitions,
        newDefinitions,
        "",
        "",
        {
          context: 2,
        },
      ),
  });
}

/** Whether a URL requests file contents. The viewer loads them for syntax and context. */
function isContents(url: string): boolean {
  return /\/api\/trpc\/(?:pr|workingCopies)\.contents(?:\?|$)/.test(url);
}

/**
 * Open the declaration-only picker with no special query prefix, and search for `query` if given.
 *
 * The index has every declaration, such as `example` and `label`, so a test that accepts the
 * first option searches for the one it means.
 */
async function openSymbols(page: Page, query?: string): Promise<void> {
  await page.goto("/workspaces/fixture");
  await page.getByRole("button", { name: "Symbols", exact: true }).waitFor();
  await page.keyboard.press("Control+o");
  const options = page.getByRole("listbox", { name: "Symbols in this review" }).getByRole("option");
  await options.first().waitFor();
  if (query === undefined) return;
  await page.getByRole("combobox", { name: "Search symbols" }).fill(query);
  await expect(options.first()).toContainText(query);
}

/**
 * Click the source word itself, even when highlighting splits it across text nodes.
 *
 * Native pointer coordinates exercise the same shadow-DOM hit testing as a real Ctrl-click.
 */
async function clickWord(page: Page, row: Locator, word: string): Promise<void> {
  const point = await wordPoint(row, word);
  await page.keyboard.down("Control");
  await page.mouse.click(point.x, point.y);
  await page.keyboard.up("Control");
}

/**
 * Find the center of a whole source name across syntax spans.
 *
 * Reuse native text ranges for stationary hover, movement, and actual navigation tests.
 */
async function wordPoint(row: Locator, word: string): Promise<{ x: number; y: number }> {
  await row.scrollIntoViewIfNeeded();
  return row.evaluate((element, name) => {
    const text = element.textContent ?? "";
    const start = text.indexOf(name);
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let offset = 0;
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      if (start >= offset && start < offset + node.length) range.setStart(node, start - offset);
      if (start + name.length > offset && start + name.length <= offset + node.length) {
        range.setEnd(node, start + name.length - offset);
        break;
      }
      offset += node.length;
    }
    const bounds = range.getBoundingClientRect();
    return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  }, word);
}

/** Count only active navigation ranges, not syntax or file-search highlights. */
async function symbolHighlights(page: Page): Promise<number> {
  return page.evaluate(() =>
    Array.from(CSS.highlights.entries())
      .filter((entry) => entry[0].startsWith("biff-symbols-"))
      .reduce((count, entry) => count + entry[1].size, 0),
  );
}
