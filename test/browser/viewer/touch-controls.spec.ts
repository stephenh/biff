import type { Locator, Page } from "@playwright/test";
import { expect, test, type Biff } from "../support/server";

test.describe("touch-controls", () => {
  // An iPad mini in landscape, the iPad with the shortest screen.
  test.use({
    viewport: { width: 1133, height: 744 },
    hasTouch: true,
    isMobile: true,
    reducedMotion: "reduce",
  });

  test("Approve saves the current hunk's approval and advances to the next hunk", async ({
    page,
    biff,
  }) => {
    // Given a review of two hunks, at the first one
    await openTwoHunks(page, biff);
    // When the reader taps Approve
    await page.getByRole("button", { name: "Approve hunk" }).tap();
    // Then the cursor is on the second hunk
    await expect(focusedLine(page)).toHaveText("const second0 = 0;");
    // And the server saved the first approval
    await expect.poll(() => approvals(biff)).toHaveLength(1);
  });

  test("Undo takes back the current hunk's approval", async ({ page, biff }) => {
    // Given an approved first hunk
    await openTwoHunks(page, biff);
    await page.getByRole("button", { name: "Approve hunk" }).tap();
    await expect(focusedLine(page)).toHaveText("const second0 = 0;");
    await expect.poll(() => approvals(biff)).toHaveLength(1);
    // And the reader scrolled back up to it
    await swipe(page, 4000);
    // When they tap Undo
    await page.getByRole("button", { name: "Undo hunk approval" }).tap();
    // Then the server has no approvals
    await expect.poll(() => approvals(biff)).toHaveLength(0);
  });

  test("tapping a line selects it without opening a composer", async ({ page, biff }) => {
    // Given a review with the cursor on its first line
    await openTwoHunks(page, biff);
    // When the reader taps another line
    await line(page, "const first3 = 3;").tap();
    // Then the cursor is on that line
    await expect(focusedLine(page)).toHaveText("const first3 = 3;");
    // And the composer stays closed
    await expect(page.getByLabel("Inline comment")).toHaveCount(0);
  });

  test("c opens a composer on the selected line", async ({ page, biff }) => {
    // Given a selected line
    await openTwoHunks(page, biff);
    await line(page, "const first3 = 3;").tap();
    // When the reader taps c
    await page.getByRole("button", { name: "Comment on selected line" }).tap();
    // Then the composer belongs to that line
    await expect(page.locator("[data-comment-overlay]")).toHaveAccessibleDescription(
      "example.ts, line 4",
    );
  });

  test("scrolling by touch keeps a selected line while it is visible", async ({ page, biff }) => {
    // Given a selected line near the middle of the screen
    await openTwoHunks(page, biff);
    await line(page, "const first8 = 8;").tap();
    // When the reader scrolls a little
    const before = await scrollTop(page);
    await swipe(page, -100);
    await expect.poll(() => scrollTop(page)).toBeGreaterThan(before);
    // Then the same line is selected
    await expect(focusedLine(page)).toHaveText("const first8 = 8;");
  });

  test("scrolling by touch moves an off-screen cursor to a visible line", async ({
    page,
    biff,
  }) => {
    // Given the cursor on the first hunk
    await openTwoHunks(page, biff);
    // When the reader scrolls to the end of the file
    await swipe(page, -4000);
    // Then the cursor is on a visible line of the second hunk
    await expect(focusedLine(page)).toHaveText(/^const second/);
    await expect(focusedLine(page)).toBeInViewport();
  });

  test("scrolling by touch prefers changed lines over unchanged ones", async ({ page, biff }) => {
    // Given one added line, 6 unchanged lines, another added line, and more unchanged lines
    const between = lines("between", 6);
    const after = lines("after", 40);
    await openFile(page, biff, {
      before: between + after,
      after: lines("first", 1) + between + lines("second", 1) + after,
    });
    // When the reader scrolls the first added line away
    await swipe(page, -120);
    await expect(line(page, "const first0 = 0;")).not.toBeInViewport();
    // Then the cursor is on the other added line, although more unchanged lines are in view
    await expect(focusedLine(page)).toHaveText("const second0 = 0;");
  });

  test("scrolling with a trackpad after a touch leaves the cursor alone", async ({
    page,
    biff,
  }) => {
    // Given a reader who scrolled by touch
    await openTwoHunks(page, biff);
    await line(page, "const first8 = 8;").tap();
    await swipe(page, -100);
    // When they scroll the selected line away with a trackpad
    await wheel(page, 1000);
    await expect(line(page, "const first34 = 34;")).toBeInViewport();
    // Then the same line is selected
    await expect(focusedLine(page)).toHaveText("const first8 = 8;");
  });

  test("d shows the deleted lines near the cursor", async ({ page, biff }) => {
    // Given a replaced line, whose old text is folded
    await openFile(page, biff, { before: "const old = 0;\n", after: lines("first", 1) });
    await expect(line(page, "const old = 0;")).toHaveCount(0);
    // When the reader taps d
    await page.getByRole("button", { name: "Deleted lines", exact: true }).tap();
    // Then the old text is on screen
    await expect(line(page, "const old = 0;")).toBeInViewport();
  });

  test("d hides the deleted lines near the cursor when they are open", async ({ page, biff }) => {
    // Given a reader who opened the old text of a replaced line
    await openFile(page, biff, { before: "const old = 0;\n", after: lines("first", 1) });
    await page.getByRole("button", { name: "Deleted lines", exact: true }).tap();
    await expect(line(page, "const old = 0;")).toBeInViewport();
    // When they tap d again
    await page.getByRole("button", { name: "Deleted lines", exact: true }).tap();
    // Then the old text is folded
    await expect(line(page, "const old = 0;")).toHaveCount(0);
  });

  test("d moves the cursor to the replacement when it hides the cursor's line", async ({
    page,
    biff,
  }) => {
    // Given a reader who opened the old text of a replaced line
    await openFile(page, biff, { before: "const old = 0;\n", after: lines("first", 1) });
    await page.getByRole("button", { name: "Deleted lines", exact: true }).tap();
    // And the reader tapped the old text
    await line(page, "const old = 0;").tap();
    await expect(focusedLine(page)).toHaveText("const old = 0;");
    // When they tap d again
    await page.getByRole("button", { name: "Deleted lines", exact: true }).tap();
    // Then the cursor is on the replacement
    await expect(focusedLine(page)).toHaveText("const first0 = 0;");
    // And the old text is folded
    await expect(line(page, "const old = 0;")).toHaveCount(0);
  });

  test("d closes a fold after the reader taps it open", async ({ page, biff }) => {
    // Given a folded line
    await openFile(page, biff, { before: "const old = 0;\n", after: lines("first", 1) });
    // And the reader tapped its strip, so the fold opened
    await page.getByRole("button", { name: "1 deleted line", exact: true }).tap();
    await expect(line(page, "const old = 0;")).toBeInViewport();
    // When they tap d once
    await page.getByRole("button", { name: "Deleted lines", exact: true }).tap();
    // Then the old text is folded
    await expect(line(page, "const old = 0;")).toHaveCount(0);
  });

  test("d closes the cursor's fold when the replacement starts with a folded import", async ({
    page,
    biff,
  }) => {
    // Given a change that replaces an import and the line below it
    await openFile(page, biff, {
      before: 'import Old from "old";\nconst old = 1;\n',
      after: 'import New from "new";\n\nconst first0 = 0;\n',
    });
    // And the reader opened the deleted lines
    await page.getByRole("button", { name: "Deleted lines", exact: true }).tap();
    // And the cursor on the deleted line
    await line(page, "const old = 1;").tap();
    await expect(focusedLine(page)).toHaveText("const old = 1;");
    // When the reader taps d. Biff folds the new import, so the cursor has to skip past it.
    await page.getByRole("button", { name: "Deleted lines", exact: true }).tap();
    // Then the deleted line is folded
    await expect(line(page, "const old = 1;")).toHaveCount(0);
  });

  test("d is disabled when a file has no replaced lines", async ({ page, biff }) => {
    // Given a review that only adds lines
    // When it opens
    await openTwoHunks(page, biff);
    // Then the button is disabled, because the file has no deleted lines to show
    await expect(page.getByRole("button", { name: "Deleted lines", exact: true })).toBeDisabled();
  });

  test("tapping the filename lets the reader pick another file", async ({ page, biff }) => {
    // Given a review of two files
    await openTwoFiles(page, biff);
    // When the reader taps the filename
    await page.getByRole("button", { name: "Change file from first.ts" }).tap();
    // And picks the other file
    await page.getByRole("option", { name: /second\.ts/ }).tap();
    // Then that file is open
    await expect(focusedLine(page)).toHaveText("const second0 = 0;");
  });

  test("tapping a shortcut in the menu runs it", async ({ page, biff }) => {
    // Given a review of two files
    await openTwoFiles(page, biff);
    // When the reader taps the next-file shortcut
    await page.getByRole("button", { name: "All shortcuts" }).tap();
    await page.getByRole("button", { name: "l Next file" }).tap();
    // Then the next file is open
    await expect(focusedLine(page)).toHaveText("const second0 = 0;");
    // And the menu is closed
    await expect(page.locator(".shortcut-menu")).toBeHidden();
  });

  test("tapping a shortcut of two keys presses both", async ({ page, biff }) => {
    // Given an open review
    await openTwoFiles(page, biff);
    // When the reader taps the shortcut for My PRs
    await page.getByRole("button", { name: "All shortcuts" }).tap();
    await page.getByRole("button", { name: "g m Go to My PRs" }).tap();
    // Then My PRs is open
    await expect(page).toHaveURL("/prs");
  });

  test("the shortcut menu leaves out shortcuts that need a held key", async ({ page, biff }) => {
    // Given an open review
    await openTwoFiles(page, biff);
    // When the reader opens the menu
    await page.getByRole("button", { name: "All shortcuts" }).tap();
    // Then it has the shortcut that toggles unmodified lines
    const menu = page.locator(".shortcut-menu");
    await expect(menu.getByText("Toggle unmodified lines")).toBeVisible();
    // And it leaves out the one that needs a held key
    await expect(menu.getByText("Hold to peek at unmodified lines")).toHaveCount(0);
  });

  test("the shortcut menu leaves out the keys whose buttons work differently", async ({
    page,
    biff,
  }) => {
    // Given an open review
    await openTwoFiles(page, biff);
    // When the reader opens the menu
    await page.getByRole("button", { name: "All shortcuts" }).tap();
    const menu = page.locator(".shortcut-menu");
    await expect(menu).toBeVisible();
    // Then it leaves out Space, because Approve first scrolls to a hunk that is off screen
    await expect(menu.getByText("Mark hunk reviewed and advance")).toHaveCount(0);
    // And it leaves out d, because the d button also closes the cursor's fold
    await expect(menu.getByText("Toggle nearby deleted lines")).toHaveCount(0);
  });

  test("Approve and Undo are disabled when a file needs no review", async ({ page, biff }) => {
    // Given a PR that only changes a lockfile
    await biff.fakes.pullRequests.create.mutate({
      alias: "example/project/12",
      title: "Update dependencies",
      author: "reviewer",
      head: "a".repeat(40),
      base: "b".repeat(40),
      files: { "yarn.lock": { after: "left-pad@1.0.0:\n" } },
    });
    // When the reader opens it
    await page.goto("/pr/example/project/12");
    await expect(focusedLine(page)).toHaveText("left-pad@1.0.0:");
    // Then the button does not offer an action that would change nothing
    await expect(page.locator(".touch-controls").getByText(/^(Approve|Undo)$/)).toBeDisabled();
  });

  test("Approve only shows the current hunk when it is off screen", async ({ page, biff }) => {
    // Given a reader who scrolled the current hunk away without touch, so the cursor stayed behind
    await openTwoHunks(page, biff);
    await page.locator("main").evaluate((element) => element.scrollTo(0, element.scrollHeight));
    await expect(line(page, "const second39 = 39;")).toBeInViewport();
    // When they tap Approve
    await page.getByRole("button", { name: "Approve hunk" }).tap();
    // Then the current hunk comes back into view
    await expect(line(page, "const first0 = 0;")).toBeInViewport();
    // And it stays unapproved
    expect(await approvals(biff)).toHaveLength(0);
  });
});

test.describe("touch-controls with a mouse", () => {
  test("the touch controls stay hidden", async ({ page, biff }) => {
    // Given a desktop browser
    // When a review opens
    await openTwoHunks(page, biff);
    // Then it has no bottom bar
    await expect(page.locator(".touch-controls")).toBeHidden();
  });
});

/**
 * Open a PR with 40 added lines, 6 unchanged lines, and 40 more added lines.
 *
 * Each hunk is taller than the screen, so a long scroll leaves only the second one in view.
 */
async function openTwoHunks(page: Page, biff: Biff) {
  const unchanged = lines("same", 6);
  await openFile(page, biff, {
    before: unchanged,
    after: lines("first", 40) + unchanged + lines("second", 40),
  });
}

/** Open a PR that adds `first.ts` and `second.ts`, at the first line of `first.ts`. */
async function openTwoFiles(page: Page, biff: Biff) {
  await biff.fakes.pullRequests.create.mutate({
    alias: "example/project/12",
    title: "Add two files",
    author: "reviewer",
    head: "a".repeat(40),
    base: "b".repeat(40),
    files: { "first.ts": { after: lines("first", 3) }, "second.ts": { after: lines("second", 3) } },
  });
  await page.goto("/pr/example/project/12");
  await expect(focusedLine(page)).toHaveText("const first0 = 0;");
}

/** Open a PR that changes one file, and wait for the cursor on its first line. */
async function openFile(page: Page, biff: Biff, file: { before: string; after: string }) {
  await biff.fakes.pullRequests.create.mutate({
    alias: "example/project/12",
    title: "Add constants",
    author: "reviewer",
    head: "a".repeat(40),
    base: "b".repeat(40),
    files: { "example.ts": file },
  });
  await page.goto("/pr/example/project/12");
  await expect(focusedLine(page)).toHaveText("const first0 = 0;");
}

/** Numbered source lines, such as `const first0 = 0;` and then `const first1 = 1;`. */
function lines(name: string, count: number): string {
  return Array.from({ length: count }, (_, i) => `const ${name}${i} = ${i};\n`).join("");
}

function focusedLine(page: Page): Locator {
  return page.locator("[data-biff-focused]");
}

function line(page: Page, text: string): Locator {
  return page.locator("[data-content] > [data-line]").filter({ hasText: text });
}

function scrollTop(page: Page): Promise<number> {
  return page.locator("main").evaluate((element) => element.scrollTop);
}

/** Read the approvals for the fixture's review from the server. */
function approvals(biff: Biff) {
  return biff.api.review.approvals.query({ review: { repo: "example/project", number: 12 } });
}

/** Scroll down by `distance` pixels as a trackpad does. */
async function wheel(page: Page, distance: number) {
  const session = await page.context().newCDPSession(page);
  await session.send("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: 500,
    y: 400,
    deltaX: 0,
    deltaY: distance,
  });
}

/** Drag a finger up (negative) or down by `distance` pixels, through Chromium's touch input. */
async function swipe(page: Page, distance: number) {
  const session = await page.context().newCDPSession(page);
  const start = distance < 0 ? 600 : 200;
  // Each drag covers at most 400px, so that the finger stays on the code. I.e. 1000px takes 3 drags.
  const drags = Math.ceil(Math.abs(distance) / 400);
  for (let drag = 0; drag < drags; drag++) {
    await session.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: 500, y: start }],
    });
    for (let step = 1; step <= 10; step++) {
      await session.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x: 500, y: start + (distance / drags) * (step / 10) }],
      });
    }
    // When the last moves are fast, Chromium treats the drag as a flick and keeps scrolling after the
    // finger lifts. Hold the finger still first, so the code scrolls by about `distance`. I.e. a busy
    // machine can send the last moves 1ms apart, and a 100px drag then scrolls by over 400px.
    await page.waitForTimeout(100);
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }
  // The code can still move briefly after the finger lifts, and Chromium ignores wheel events until
  // it stops. Wait for 10 frames in a row at the same position.
  await page.locator("main").evaluate(async (element) => {
    for (let still = 0, top = element.scrollTop; still < 10; still++) {
      await new Promise(requestAnimationFrame);
      if (element.scrollTop !== top) still = 0;
      top = element.scrollTop;
    }
  });
}
