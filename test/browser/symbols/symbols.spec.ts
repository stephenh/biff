import { chromium, expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { createTwoFilesPatch } from "diff";
import type { ReviewSymbol, SymbolIndex } from "../../../src/shared/symbols";
import {
  beforeContents,
  isContents,
  localReviewFixture,
  fakeApi,
  serveContents,
  type ApiHandlers,
} from "../fixtures/fakeApi";
import { activity } from "../fixtures/activity";

test.describe("Review symbols", () => {
  let browser: Browser;
  let page: Page;
  let api: ApiHandlers;
  let hold: Promise<void> | undefined;
  let started: ReturnType<typeof Promise.withResolvers<void>>;
  let paintedAtRequest: boolean;
  let ambiguous: boolean;
  let failed: boolean;
  let progressive: boolean;
  let advanced: boolean;
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  const reviewId = "c".repeat(64);
  const oldMain =
    'saveReview(); // previous call\n// saveReview helps reviewers.\nconst example = "saveReview";\n';
  const newMain =
    'saveReview(); // current call\n// saveReview helps reviewers.\nconst example = "saveReview";\n';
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
  const declarations: ReviewSymbol[] = [
    { name: "saveReview", kind: "function", path: "definitions.ts", side: "RIGHT", line: 46 },
    { name: "saveReview", kind: "function", path: "definitions.ts", side: "LEFT", line: 45 },
  ];

  test.beforeAll(async () => {
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium",
    });
  });
  test.afterAll(async () => {
    await browser.close();
  });
  test.afterEach(async () => {
    await page.close();
  });
  test.beforeEach(async () => {
    page = await browser.newPage({
      baseURL: "http://127.0.0.1:5173",
      viewport: { width: 1440, height: 900 },
      reducedMotion: "reduce",
    });
    hold = undefined;
    ambiguous = false;
    failed = false;
    progressive = false;
    advanced = false;
    paintedAtRequest = false;
    started = Promise.withResolvers<void>();
    await page.route("**/api/**", (route) => route.fulfill({ json: [] }));
    api = await fakeApi(page, {
      // An ambiguous review adds a second declaration of saveReview to main.ts.
      "workspaces.review": () => {
        const revision = {
          commit_id: head,
          change_id: "k".repeat(32),
          description: "Symbol fixture",
        };
        const patch =
          createTwoFilesPatch("main.ts", "main.ts", oldMain, mainSource(), "", "", { context: 2 }) +
          createTwoFilesPatch(
            "definitions.ts",
            "definitions.ts",
            oldDefinitions,
            newDefinitions,
            "",
            "",
            { context: 2 },
          );
        return localReviewFixture({
          selected: revision,
          base: { ...revision, commit_id: base },
          patch,
          changes: "all",
          identity: { id: reviewId, closed: false },
          progressScope: reviewId,
        });
      },
      "review.identity": () => ({ id: reviewId, closed: false }),
      "review.symbols": async () => {
        paintedAtRequest = await page
          .locator("[data-content] > [data-line]")
          .filter({ hasText: "current call" })
          .isVisible();
        started.resolve();
        await hold;
        if (failed)
          return {
            symbols: [],
            completed: 1,
            total: 2,
            state: "failed",
            errors: ["Source unavailable"],
          } satisfies SymbolIndex;
        const symbols = [
          ...declarations,
          ...(ambiguous
            ? [
                {
                  name: "saveReview",
                  kind: "function",
                  path: "main.ts",
                  side: "RIGHT" as const,
                  line: 4,
                },
              ]
            : []),
          ...(advanced
            ? [
                {
                  name: "example",
                  kind: "constant",
                  path: "main.ts",
                  side: "RIGHT" as const,
                  line: 3,
                },
              ]
            : []),
        ];
        return {
          symbols,
          completed: progressive && !advanced ? 1 : 2,
          total: 2,
          state: progressive && !advanced ? "indexing" : "complete",
          errors: [],
        } satisfies SymbolIndex;
      },
    });
    /** The current main.ts, which an ambiguous review extends with a second saveReview declaration. */
    function mainSource() {
      return ambiguous ? `${newMain}function saveReview() {}\n` : newMain;
    }
    serveContents(api, (file) =>
      file === "main.ts"
        ? {
            oldFile: { name: file, contents: oldMain },
            newFile: { name: file, contents: mainSource() },
          }
        : {
            oldFile: { name: file, contents: oldDefinitions },
            newFile: { name: file, contents: newDefinitions },
          },
    );
  });

  test("paints the first diff before starting symbol work", async () => {
    // Given a symbol request held indefinitely
    const latch = Promise.withResolvers<void>();
    hold = latch.promise;
    try {
      // When the review opens and background indexing starts
      await page.goto("/workspaces/fixture");
      await started.promise;
      // Then the initial source was already visible at admission
      expect(paintedAtRequest).toEqual(true);
    } finally {
      latch.resolve();
    }
  });

  test("file navigation works while symbol indexing is held", async () => {
    // Given a visible review with an unfinished symbol request
    const latch = Promise.withResolvers<void>();
    hold = latch.promise;
    await page.goto("/workspaces/fixture");
    await started.promise;
    try {
      // When the reader moves to another file
      await page.keyboard.press("l");
      // Then source navigation finishes without waiting for indexing
      await expect(page.getByLabel("Current file")).toHaveAttribute("title", "definitions.ts");
    } finally {
      latch.resolve();
    }
  });

  test("Ctrl+O can open while declarations are still indexing", async () => {
    // Given a held background index
    const latch = Promise.withResolvers<void>();
    hold = latch.promise;
    await page.goto("/workspaces/fixture");
    await started.promise;
    try {
      // When the reader opens symbol search
      await page.keyboard.press("Control+o");
      // Then the picker describes pending work instead of claiming no symbols exist
      await expect(
        page
          .getByRole("dialog", { name: "Find symbol", exact: true })
          .getByText("Indexing declarations…"),
      ).toBeVisible();
    } finally {
      latch.resolve();
    }
  });

  test("Ctrl+O fuzzy search reveals a declaration outside diff context", async () => {
    // Given a loaded declaration outside the changed hunks
    await openSymbols(page);
    // When a fuzzy name is accepted
    await page.getByRole("combobox", { name: "Search symbols" }).fill("svRv");
    await page.getByRole("listbox", { name: "Symbols in this review" }).getByRole("option").click();
    // Then navigation expands the exact full-source line
    await expect(page.locator("[data-biff-focused]")).toHaveText("export function saveReview() {}");
  });

  test("Ctrl-click follows a function name mentioned in a comment", async () => {
    // Given an indexed comment mentioning a declaration in another file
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

  test("Ctrl-click follows names inside strings", async () => {
    // Given an indexed identifier inside a string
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

  test("holding Control highlights known names", async () => {
    // Given indexed source text
    await openSymbols(page);
    await page.keyboard.press("Escape");
    // When Control is held
    await page.keyboard.down("Control");
    // Then known names have navigation highlights
    await expect.poll(() => symbolHighlights(page)).toBeGreaterThan(0);
    await page.screenshot({ path: test.info().outputPath("symbol-links.png") });
  });

  test("releasing Control clears navigation highlights", async () => {
    // Given visible navigation highlights while Control is held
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

  test("ambiguous names open a declaration chooser instead of guessing", async () => {
    // Given two same-named definitions in this comparison
    ambiguous = true;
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

  test("Back returns to the clicked comment rather than the nearest changed hunk", async () => {
    // Given a comment-to-definition jump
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

  test("base search uses old source coordinates independently of head", async () => {
    // Given head and base declarations on different lines
    await openSymbols(page);
    // When searching the base snapshot
    await page.getByLabel("Symbol revision").selectOption("LEFT");
    await page.screenshot({ path: test.info().outputPath("symbol-picker.png") });
    // Then the option displays the base coordinate
    await expect(
      page.getByRole("listbox", { name: "Symbols in this review" }).getByRole("option"),
    ).toHaveText("saveReviewdefinitions.ts:45function");
  });

  test("an indexing failure remains retryable after closing the picker", async () => {
    // Given an incomplete index shown in the declaration picker
    failed = true;
    await page.goto("/workspaces/fixture");
    await started.promise;
    await page.keyboard.press("Control+o");
    await page.getByText("Symbol index incomplete. Open Activity to retry.").waitFor();
    // And the picker is closed after its source recovers
    await page.keyboard.press("Escape");
    failed = false;
    // When the reader retries from the shell's existing Activity feedback
    await activity(page, "Activity: 1 operation needs attention").click();
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Control+o");
    // Then a usable declaration replaces the incomplete state
    await expect(
      page.getByRole("listbox", { name: "Symbols in this review" }).getByRole("option"),
    ).toHaveCount(1);
  });

  test("the symbol picker fits a narrow reading surface", async () => {
    // Given a phone-width review
    await page.setViewportSize({ width: 390, height: 844 });
    // When symbol search opens
    await openSymbols(page);
    await page.screenshot({ path: test.info().outputPath("symbol-picker-mobile.png") });
    // Then the complete picker remains within the viewport
    await expect(page.getByRole("dialog", { name: "Find symbol", exact: true })).toBeInViewport({
      ratio: 1,
    });
  });

  test("moving within a known name does not repeatedly reset its hover feedback", async () => {
    // Given pointer feedback on a known name with Control held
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

  test("holding Control activates hover feedback without moving the pointer again", async () => {
    // Given a pointer already resting on a known identifier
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

  test("progressive indexing retains active highlights while Control is held", async () => {
    // Given active navigation highlights while another file is still indexing
    progressive = true;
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
    // When another declaration arrives
    advanced = true;
    await page.waitForFunction(() =>
      Array.from(CSS.highlights.entries()).some(
        (entry) =>
          entry[0].startsWith("biff-symbols-") &&
          Array.from(entry[1]).some((range) => range.toString() === "example"),
      ),
    );
    // Then the active highlight layer is retained rather than removed and rebuilt from empty
    expect(
      await original.evaluate((highlight) =>
        Array.from(CSS.highlights.values()).includes(highlight),
      ),
    ).toEqual(true);
  });

  test("Left returns to the exact Ctrl-click origin", async () => {
    // Given a jump from a comment while the keyboard cursor is on another row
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

  test("Right restores the destination's latest reading coordinate", async () => {
    // Given a declaration jump followed by ordinary reading
    await openSymbols(page);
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

  test("local movement after Back preserves Forward", async () => {
    // Given a declaration jump followed by Back
    await openSymbols(page);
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

  test("same-file jumps participate in browser Back and Forward", async () => {
    // Given a same-file declaration selected from an ambiguous Ctrl-click
    ambiguous = true;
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

  test("a new jump after Back discards the old forward branch", async () => {
    // Given a cross-file jump followed by Back
    ambiguous = true;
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

  test("jumps publish a side-aware line anchor", async () => {
    // Given base declarations are selected
    await openSymbols(page);
    await page.getByLabel("Symbol revision").selectOption("LEFT");
    // When the old-side declaration is accepted
    await page.keyboard.press("Enter");
    // Then its URL identifies both the file and old-side source coordinate
    await expect(page).toHaveURL("http://127.0.0.1:5173/workspaces/fixture/f/definitions.ts#L45");
  });

  test("an explicit line URL wins over a previously saved cursor", async () => {
    // Given a saved reading cursor at the declaration
    await openSymbols(page);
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

  test("Back remains usable while destination source is held", async () => {
    // Given a destination whose full source cannot finish loading yet
    const requested = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    beforeContents(api, async (path) => {
      if (path !== "definitions.ts") return;
      requested.resolve();
      await release.promise;
    });
    await openSymbols(page);
    // When a declaration jump starts loading and the reader returns before it finishes
    try {
      await page.keyboard.press("Enter");
      await requested.promise;
      await page.keyboard.press("ArrowLeft");
      await page.locator("[data-biff-focused]").filter({ hasText: "current call" }).waitFor();
      const response = page.waitForResponse(
        (response) =>
          isContents(response.url()) && response.request().postDataJSON().path === "definitions.ts",
      );
      release.resolve();
      await response;
      // Then late source hydration cannot steal focus back to the destination
      await expect(page.locator("[data-biff-focused]")).toHaveText("saveReview(); // current call");
    } finally {
      release.resolve();
    }
  });

  test("reading after a jump keeps the shareable anchor unchanged", async () => {
    // Given a declaration checkpoint
    await openSymbols(page);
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

  test("Ctrl-clicking a private method name does not jump to its public namesake", async () => {
    // Given indexed public and private methods with the same identifier stem
    await openPrivateSymbols(page, api);
    // When the identifier letters in a private call are Ctrl-clicked
    await clickWord(page, page.locator('[data-content] > [data-line="2"]'), "foo");
    // Then navigation keeps the hash prefix and selects the private declaration
    await expect(page.locator("[data-biff-focused]")).toHaveText("  #foo() { return 1; }");
  });

  test("the private-name hash is also a Ctrl-click target", async () => {
    // Given an indexed private method
    await openPrivateSymbols(page, api);
    // When the hash character itself is Ctrl-clicked
    await clickWord(page, page.locator('[data-content] > [data-line="2"]'), "#");
    // Then the whole private identifier resolves to its declaration
    await expect(page.locator("[data-biff-focused]")).toHaveText("  #foo() { return 1; }");
  });

  test("public calls stay distinct from private calls", async () => {
    // Given indexed public and private methods with the same identifier stem
    await openPrivateSymbols(page, api);
    // When a public call is Ctrl-clicked
    await clickWord(page, page.locator('[data-content] > [data-line="3"]'), "foo");
    // Then only the public declaration is selected
    await expect(page.locator("[data-biff-focused]")).toHaveText("  foo() { return 2; }");
  });

  test("private reference highlights include the complete hash-prefixed name", async () => {
    // Given a private reference and its indexed declaration
    await openPrivateSymbols(page, api);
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
            .map((range) => range.toString()),
        ),
      )
      .toEqual(["#foo"]);
    await page.screenshot({ path: test.info().outputPath("private-symbol-links.png") });
  });

  test("a private call cannot fall back to an indexed public namesake", async () => {
    // Given only the public method is available in the index
    await openPrivateSymbols(page, api, false);
    // When the private call is Ctrl-clicked
    await clickWord(page, page.locator('[data-content] > [data-line="2"]'), "foo");
    // Then no declaration jump occurs
    await expect(page.locator("[data-biff-focused]")).toHaveText("class Example {");
  });

  test("ordinary double-click selection does not adopt symbol-specific tokenization", async () => {
    // Given a private call in readable source
    await openPrivateSymbols(page, api);
    const point = await wordPoint(page.locator('[data-content] > [data-line="2"]'), "foo");
    // When the name is double-clicked without a navigation modifier
    await page.mouse.dblclick(point.x, point.y);
    // Then existing word selection still selects the identifier letters without the hash
    expect(await page.evaluate(() => window.getSelection()!.toString())).toEqual("foo");
  });
});

/** Supply a real rendered JavaScript class and an index containing distinct public/private names. */
async function openPrivateSymbols(
  page: Page,
  api: ApiHandlers,
  includePrivate = true,
): Promise<void> {
  const source =
    "class Example {\n  run() { this.#foo(); }\n  publicCall() { this.foo(); }\n  #foo() { return 1; }\n  foo() { return 2; }\n}\n";
  const symbols: ReviewSymbol[] = [
    { name: "foo", kind: "method", scope: "Example", path: "example.js", side: "RIGHT", line: 5 },
    ...(includePrivate
      ? [
          {
            name: "#foo",
            kind: "method",
            scope: "Example",
            path: "example.js",
            side: "RIGHT" as const,
            line: 4,
          },
        ]
      : []),
  ];
  api["workspaces.review"] = () =>
    localReviewFixture({
      selected: {
        commit_id: "a".repeat(40),
        change_id: "qwerty",
        description: "Private symbols fixture",
      },
      identity: { id: "c".repeat(64), closed: false },
      progressScope: "c".repeat(64),
      patch: createTwoFilesPatch("example.js", "example.js", "", source),
    });
  api["review.symbols"] = () => ({
    symbols,
    completed: 1,
    total: 1,
    state: "complete",
    errors: [],
  });
  serveContents(api, () => ({
    oldFile: { name: "example.js", contents: "" },
    newFile: { name: "example.js", contents: source },
  }));
  await openSymbols(page);
  await page.keyboard.press("Escape");
  await page.evaluate(() => document.fonts.ready);
}

/** Open the declaration-only picker with no special query prefix. */
async function openSymbols(page: Page): Promise<void> {
  await page.goto("/workspaces/fixture");
  await page.getByRole("button", { name: "Symbols", exact: true }).waitFor();
  await page.keyboard.press("Control+o");
  await page
    .getByRole("listbox", { name: "Symbols in this review" })
    .getByRole("option")
    .first()
    .waitFor();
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
