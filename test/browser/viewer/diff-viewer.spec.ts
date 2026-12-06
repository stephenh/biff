import { readFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import { filesFromPatch } from "../../fakes/FakeWorkingCopyProvider";
import { expect, test, type Biff } from "../support/server";

/** The demo review's diff: `src/reviews.ts`, `schema/review.graphql` and `settings.json`. */
const demoPatch = readFileSync(new URL("../../fixtures/demo.diff", import.meta.url), "utf8");

test.describe("viewer", () => {
  // Each test builds its own context and fixture state, so tests can spread across workers and CI shards.
  test.describe.configure({ mode: "parallel" });
  // Keep layout assertions immediate; reduced motion is also a supported UI mode.
  test.use({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" });

  test("a quick pass over a deletion never expands it", async ({ page, biff }) => {
    // Given a collapsed block of two deleted lines
    await openDemoReview(page, biff);
    const rows = page.locator('[data-content] > [data-deletion-fold="deletion:8"]');

    // When the pointer leaves before the 50ms delay has elapsed
    await rows.first().hover();
    await page.clock.runFor(49);
    await page.mouse.move(0, 0);
    await page.clock.runFor(100);

    // Then the entire block stays a single 10px strip
    expect(await rowHeights(rows)).toEqual([10]);
  });

  test("hover expansion waits the full 50ms", async ({ page, biff }) => {
    // Given a collapsed block of two deleted lines
    await openDemoReview(page, biff);
    const rows = page.locator('[data-content] > [data-deletion-fold="deletion:8"]');

    // When the pointer remains over the strip for only 49ms
    await rows.first().hover();
    await page.clock.runFor(49);

    // Then the code is still collapsed
    expect(await rowHeights(rows)).toEqual([10]);
  });

  test("a deliberate hover reveals every deleted row at the normal text size", async ({
    page,
    biff,
  }) => {
    // Given a collapsed block of two deleted lines
    await openDemoReview(page, biff);
    const rows = page.locator('[data-content] > [data-deletion-fold="deletion:8"]');

    // When the pointer stays for 50ms
    await rows.first().hover();
    await page.clock.runFor(50);

    // Then both rows expand with the same typography as new code
    expect(await rowHeights(rows)).toEqual([35, 35]);
    expect(
      await rows.evaluateAll((elements) =>
        elements.map((element) => getComputedStyle(element).fontSize),
      ),
    ).toEqual(["22px", "22px"]);
  });

  test("moving away collapses the whole revealed block", async ({ page, biff }) => {
    // Given an expanded deletion block
    await openDemoReview(page, biff);
    const rows = page.locator('[data-content] > [data-deletion-fold="deletion:8"]');
    await rows.first().hover();
    await page.clock.runFor(50);

    // When the pointer moves into the header
    await page.mouse.move(0, 0);

    // Then the block returns to one thin strip
    expect(await rowHeights(rows)).toEqual([10]);
  });

  test("keyboard focus reveals old code without a hover delay", async ({ page, biff }) => {
    // Given a collapsed deletion block
    await openDemoReview(page, biff);
    const rows = page.locator('[data-content] > [data-deletion-fold="deletion:8"]');

    // When a keyboard user focuses its strip
    await page.getByRole("button", { name: "2 deleted lines", exact: true }).focus();

    // Then the whole block is immediately readable
    expect(await rowHeights(rows)).toEqual([35, 35]);
  });

  test("Settings can keep all deleted lines expanded", async ({ page, biff }) => {
    // Given collapsed deleted lines
    await openDemoReview(page, biff);
    const deletions = page.locator('[data-content] > [data-line-type="change-deletion"]');

    // When the reader disables collapsing
    await page.getByRole("button", { name: "Biff menu", exact: true }).click();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByLabel("Collapse deleted lines").uncheck();
    await page.keyboard.press("Escape");

    // Then every deleted row is readable without hovering
    expect(await rowHeights(deletions)).toEqual([35, 35, 35, 35]);
  });

  test("n scrolls to the next hunk within the same file", async ({ page, biff }) => {
    // Given the demo's first hunk, inside an @@ section containing three edits
    await openDemoReview(page, biff);

    // When the reader moves forward one hunk
    await page.keyboard.press("n");

    // Then the second hunk in reviews.ts is selected and visually centered
    expect(await page.getByLabel("Current file").textContent()).toBe("reviews.ts");
    const hunk = page.locator("[data-line][data-biff-focused]");
    await hunk.waitFor({ state: "attached" });
    const viewport = await page.locator("main").boundingBox();
    const bounds = await hunk.boundingBox();
    expect(await hunk.getAttribute("data-line-index")).toBe("10,7");
    expect(
      Math.abs(bounds!.y + bounds!.height / 2 - viewport!.y - viewport!.height / 2),
    ).toBeLessThan(2);
  });

  test("n crosses the last hunk into the next file", async ({ page, biff }) => {
    // Given the demo's first file at its third and final hunk
    await openDemoReview(page, biff);
    await page.keyboard.press("n");
    await page.keyboard.press("n");

    // When the reader advances again
    await page.keyboard.press("n");

    // Then the next file opens at its first hunk
    expect(await page.getByLabel("Current file").textContent()).toBe("review.graphql");
    await expect(page.locator("[data-biff-focused]")).toHaveText("status: ReviewStatus!");
  });

  test("p crosses the first hunk into the previous file's last hunk", async ({ page, biff }) => {
    // Given the demo's second file at its first hunk
    await openDemoReview(page, biff);
    await page.keyboard.press("l");

    // When the reader moves backward one hunk
    await page.keyboard.press("p");

    // Then the previous file opens at its last hunk
    expect(await page.getByLabel("Current file").textContent()).toBe("reviews.ts");
    await expect(page.locator("[data-biff-focused]")).toHaveText(
      "const fileCount = review.files.length;",
    );
  });

  test("l skips remaining hunks and opens the next file", async ({ page, biff }) => {
    // Given the demo's first file still at its first hunk
    await openDemoReview(page, biff);

    // When the reader requests the next file
    await page.keyboard.press("l");

    // Then the next file opens at its first hunk
    expect(await page.getByLabel("Current file").textContent()).toBe("review.graphql");
    await expect(page.locator("[data-biff-focused]")).toHaveText("status: ReviewStatus!");
  });

  test("h opens the previous file at its first hunk", async ({ page, biff }) => {
    // Given the demo's second file
    await openDemoReview(page, biff);
    await page.keyboard.press("l");

    // When the reader requests the previous file
    await page.keyboard.press("h");

    // Then the previous file opens at its first hunk
    expect(await page.getByLabel("Current file").textContent()).toBe("reviews.ts");
    await expect(page.locator("[data-biff-focused]")).toHaveText("const PAGE_SIZE = 50;");
  });

  test("p centers the first hunk even near the beginning of a file", async ({ page, biff }) => {
    // Given the second hunk in reviews.ts
    await openDemoReview(page, biff);
    await page.keyboard.press("n");

    // When the reader navigates backward
    await page.keyboard.press("p");

    // Then the first added line is centered, not clamped to the viewport top
    const line = await page.locator("[data-biff-focused]").boundingBox();
    const viewport = await page.locator("main").boundingBox();
    expect(Math.abs(line!.y + line!.height / 2 - viewport!.y - viewport!.height / 2)).toBeLessThan(
      2,
    );
  });

  test("the last hunk can be centered near the end of a file", async ({ page, biff }) => {
    // Given the second hunk in reviews.ts
    await openDemoReview(page, biff);
    await page.keyboard.press("n");

    // When the reader navigates to its final hunk
    await page.keyboard.press("n");

    // Then the final hunk is centered rather than clamped to the viewport bottom
    const line = await page.locator("[data-biff-focused]").boundingBox();
    const viewport = await page.locator("main").boundingBox();
    expect(Math.abs(line!.y + line!.height / 2 - viewport!.y - viewport!.height / 2)).toBeLessThan(
      2,
    );
  });

  test("j moves to the next context line and centers it", async ({ page, biff }) => {
    // Given focus on the first added line in reviews.ts
    await openDemoReview(page, biff);

    // When the reader steps down one line
    await page.keyboard.press("j");

    // Then the following context line is focused at the center
    const focused = page.locator("[data-biff-focused]");
    expect(await focused.getAttribute("data-line-index")).toBe("4,3");
    const line = await focused.boundingBox();
    const viewport = await page.locator("main").boundingBox();
    expect(Math.abs(line!.y + line!.height / 2 - viewport!.y - viewport!.height / 2)).toBeLessThan(
      2,
    );
  });

  test("k skips the preceding collapsed deletion and centers the context line", async ({
    page,
    biff,
  }) => {
    // Given focus on the first added line in reviews.ts
    await openDemoReview(page, biff);

    // When the reader steps up one visible line
    await page.keyboard.press("k");

    // Then the context line before the deletion is focused and centered
    const focused = page.locator("[data-biff-focused]");
    expect(await focused.getAttribute("data-line-index")).toBe("1,1");
    const line = await focused.boundingBox();
    const viewport = await page.locator("main").boundingBox();
    expect(Math.abs(line!.y + line!.height / 2 - viewport!.y - viewport!.height / 2)).toBeLessThan(
      2,
    );
  });

  test("line navigation skips an entire collapsed deletion block", async ({ page, biff }) => {
    // Given focus on the context before the second hunk's deletion block
    await openDemoReview(page, biff);
    await page.keyboard.press("n");
    await page.keyboard.press("k");

    // When the reader steps down one visible line
    await page.keyboard.press("j");

    // Then focus returns to the addition instead of the hidden second deletion
    expect(await page.locator("[data-biff-focused]").getAttribute("data-line-index")).toBe("10,7");
  });

  test("resting the pointer over a line never selects it", async ({ page, biff }) => {
    // Given a context line below the current selection
    await openDemoReview(page, biff);
    const target = page.locator('[data-line][data-line-index="5,4"]');

    // When the pointer rests there longer than the former hover delay
    await target.hover();
    await page.clock.runFor(1000);

    // Then the previous line remains selected
    expect(await page.locator("[data-biff-focused]").getAttribute("data-line-index")).toBe("3,2");
  });

  test("clicking a line selects it without scrolling", async ({ page, biff }) => {
    // Given a context line below the current selection
    await openDemoReview(page, biff);
    const target = page.locator('[data-line][data-line-index="5,4"]');
    const before = await page.locator("main").evaluate((element) => element.scrollTop);

    // When the reader clicks the line
    await target.click();

    // Then that line is selected in place
    expect(await page.locator("[data-biff-focused]").getAttribute("data-line-index")).toBe("5,4");
    expect(await page.locator("main").evaluate((element) => element.scrollTop)).toBe(before);
  });

  test("moving across lines leaves selection alone", async ({ page, biff }) => {
    // Given the pointer over another line
    await openDemoReview(page, biff);
    await page.locator('[data-line][data-line-index="5,4"]').hover();
    await page.clock.runFor(200);

    // When the pointer moves away
    await page.mouse.move(0, 0);
    await page.clock.runFor(100);

    // Then the old selection remains
    expect(await page.locator("[data-biff-focused]").getAttribute("data-line-index")).toBe("3,2");
  });

  test("keyboard navigation continues from a line selected via its gutter", async ({
    page,
    biff,
  }) => {
    // Given a line selected by clicking its line number
    await openDemoReview(page, biff);
    await page.locator('[data-gutter] [data-line-index="5,4"]').click();

    // When the reader steps down with j
    await page.keyboard.press("j");

    // Then navigation continues from the clicked line
    expect(await page.locator("[data-biff-focused]").getAttribute("data-line-index")).toBe("6,5");
  });

  test("the pointer cannot steal selection after keyboard navigation", async ({ page, biff }) => {
    // Given the pointer resting on a context line
    await openDemoReview(page, biff);
    await page.locator('[data-line][data-line-index="5,4"]').hover();
    await page.clock.runFor(200);

    // When the reader navigates using the keyboard
    await page.keyboard.press("j");
    await page.clock.runFor(100);

    // Then the keyboard-selected line stays selected
    expect(await page.locator("[data-biff-focused]").getAttribute("data-line-index")).toBe("4,3");
  });

  test("selecting a hovered deletion keeps its block expanded", async ({ page, biff }) => {
    // Given a two-line deletion block
    await openDemoReview(page, biff);
    const rows = page.locator('[data-content] > [data-deletion-fold="deletion:8"]');

    // When the pointer expands the block and the reader clicks its first line
    await rows.first().hover();
    await page.clock.runFor(50);
    await expect(rows.first()).toHaveAttribute("data-line", "8");
    await rows.first().click();

    // Then selection preserves the expanded code under the mouse
    expect(await page.locator("[data-biff-focused]").getAttribute("data-line-index")).toBe("8,7");
    expect(await rowHeights(rows)).toEqual([35, 35]);
  });

  test("tapping d leaves nearby deleted blocks open", async ({ page, biff }) => {
    // Given collapsed deletions around the selected line
    await openDemoReview(page, biff);
    const rows = page.locator('[data-content] > [data-line-type="change-deletion"]');

    // When d is tapped and released
    await page.keyboard.press("d");

    // Then nearby deletions remain readable after release
    expect(await rowHeights(rows)).toEqual([35, 35, 35, 35]);
  });

  test("tapping d again closes the toggled blocks", async ({ page, biff }) => {
    // Given deletions latched open by a tap
    await openDemoReview(page, biff);
    await page.keyboard.press("d");

    // When d is tapped again
    await page.keyboard.press("d");

    // Then the deleted blocks return to thin strips
    expect(await rowHeights(page.locator("[data-content] > [data-host-fold-collapsed]"))).toEqual([
      10, 10, 10,
    ]);
  });

  test("holding Shift+D reveals deletions immediately", async ({ page, biff }) => {
    // Given collapsed deletions
    await openDemoReview(page, biff);
    // When the reader presses and holds Shift+D
    await page.keyboard.down("Shift");
    await page.keyboard.down("D");
    await page.clock.runFor(300);

    // Then nearby old code is readable during the hold
    expect(
      await rowHeights(page.locator('[data-content] > [data-line-type="change-deletion"]')),
    ).toEqual([35, 35, 35, 35]);
  });

  test("releasing Shift+D restores collapsed deletions", async ({ page, biff }) => {
    // Given a temporary Shift+D peek
    await openDemoReview(page, biff);
    await page.keyboard.down("Shift");
    await page.keyboard.down("D");
    await page.clock.runFor(300);

    // When the reader releases D
    await page.keyboard.up("D");

    // Then the original collapsed state returns
    expect(await rowHeights(page.locator("[data-content] > [data-host-fold-collapsed]"))).toEqual([
      10, 10, 10,
    ]);
  });

  test("holding Shift+D preserves a previously latched-open state", async ({ page, biff }) => {
    // Given deletions already latched open
    await openDemoReview(page, biff);
    await page.keyboard.press("d");

    // When the reader holds Shift+D and releases it
    await page.keyboard.down("Shift");
    await page.keyboard.down("D");
    await page.clock.runFor(300);
    await page.keyboard.up("D");

    // Then the toggle remains open
    expect(
      await rowHeights(page.locator('[data-content] > [data-line-type="change-deletion"]')),
    ).toEqual([35, 35, 35, 35]);
  });

  test("losing window focus cancels a temporary deletion peek", async ({ page, biff }) => {
    // Given a held deletion peek
    await openDemoReview(page, biff);
    await page.keyboard.down("Shift");
    await page.keyboard.down("D");
    await page.clock.runFor(300);

    // When the window loses focus before keyup
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));

    // Then temporary deletions close
    expect(await rowHeights(page.locator("[data-content] > [data-host-fold-collapsed]"))).toEqual([
      10, 10, 10,
    ]);
  });

  test("d reveals only the current block and three blocks on each side", async ({ page, biff }) => {
    // Given nine replacement blocks separated by unchanged lines
    await page.clock.install();
    const body = Array.from(
      { length: 9 },
      (_, index) => `-const old${index} = 0;\n+const new${index} = 0;\n const keep${index} = 1;`,
    ).join("\n");
    const patch = `diff --git a/nearby.ts b/nearby.ts\n--- a/nearby.ts\n+++ b/nearby.ts\n@@ -1,18 +1,18 @@\n${body}\n`;
    // Native virtual rendering is frame-driven, including the first mounted window.
    await page.clock.resume();
    await openFixtureReview(page, biff, patch);
    // And the cursor is on the middle replacement
    for (let index = 0; index < 4; index++) await page.keyboard.press("n");

    // When nearby deletions are opened and the cursor enters the middle deletion
    await page.keyboard.press("d");
    await page.keyboard.press("k");

    // Then the farthest block on each side stays collapsed
    expect(
      await rowHeights(
        page.locator(
          '[data-content] > :is([data-line-type="change-deletion"], [data-host-fold-collapsed])',
        ),
      ),
    ).toEqual([10, 35, 35, 35, 35, 35, 35, 35, 10]);
  });

  test("changing files clears the deletion toggle and opens code near the picker", async ({
    page,
    biff,
  }) => {
    // Given deletions latched open in reviews.ts
    await openDemoReview(page, biff);
    await page.keyboard.press("d");

    // When the reader opens the next file
    await page.keyboard.press("l");
    await page.locator("[data-biff-focused]").waitFor({ state: "visible" });

    // Then the new file uses collapsed deletions and starts near the picker
    expect(await page.locator('[data-content] > [data-line-type="change-deletion"]').count()).toBe(
      0,
    );
    await expect
      .poll(async () => {
        const code = await page.locator("diffs-container").boundingBox();
        const viewport = await page.locator("main").boundingBox();
        return code && viewport ? Math.abs(code.y - viewport.y - 8) : Infinity;
      })
      .toBeLessThan(2);
  });

  test("plain d stays toggled regardless of how long it is held", async ({ page, biff }) => {
    // Given collapsed deletions
    await openDemoReview(page, biff);
    // When plain d is held, including auto-repeat, and released
    await page.keyboard.down("d");
    await page.clock.runFor(1000);
    await page.keyboard.down("d");
    await page.keyboard.up("d");

    // Then the toggle remains open
    expect(
      await rowHeights(page.locator('[data-content] > [data-line-type="change-deletion"]')),
    ).toEqual([35, 35, 35, 35]);
  });

  test("opening nearby deletions preserves an off-center selected line", async ({ page, biff }) => {
    // Given the second hunk with the selection manually scrolled off-center
    await openDemoReview(page, biff);
    await page.keyboard.press("n");
    await page.locator("main").evaluate((element) => {
      element.scrollTop += 80;
    });
    const focused = page.locator("[data-biff-focused]");
    const before = await focused.boundingBox();

    // When deletions above and below it expand
    await page.keyboard.press("d");

    // Then the selected line stays at exactly the same screen height
    const after = await focused.boundingBox();
    expect(Math.abs(after!.y - before!.y)).toBeLessThan(1);
  });

  test("closing nearby deletions preserves an off-center selected line", async ({ page, biff }) => {
    // Given expanded deletions around an off-center selected line
    await openDemoReview(page, biff);
    await page.keyboard.press("n");
    await page.keyboard.press("d");
    await page.locator("main").evaluate((element) => {
      element.scrollTop += 80;
    });
    const focused = page.locator("[data-biff-focused]");
    const before = await focused.boundingBox();

    // When the deletions collapse
    await page.keyboard.press("d");

    // Then the selected line stays at exactly the same screen height
    const after = await focused.boundingBox();
    expect(Math.abs(after!.y - before!.y)).toBeLessThan(1);
  });

  test("hover expansion above the selection keeps that line anchored", async ({ page, biff }) => {
    // Given focus on the second hunk
    await openDemoReview(page, biff);
    await page.keyboard.press("n");
    const focused = page.locator("[data-biff-focused]");
    const before = await focused.boundingBox();

    // When the deletion directly above it expands on hover
    await page.locator('[data-content] > [data-deletion-fold="deletion:8"]').first().hover();
    await page.clock.runFor(50);

    // Then only surrounding content moves
    const after = await focused.boundingBox();
    expect(Math.abs(after!.y - before!.y)).toBeLessThan(1);
  });

  test("j skips a collapsed deletion strip when moving forward", async ({ page, biff }) => {
    // Given focus on the context before the first deletion
    await openDemoReview(page, biff);
    await page.keyboard.press("k");

    // When the reader moves down one readable line
    await page.keyboard.press("j");

    // Then focus skips the deletion strip and lands on the added line
    expect(await page.locator("[data-biff-focused]").getAttribute("data-line-index")).toBe("3,2");
  });

  test("expanded deleted lines remain available to line navigation", async ({ page, biff }) => {
    // Given deletions expanded using d
    await openDemoReview(page, biff);
    await page.keyboard.press("d");

    // When the reader moves up from the first addition
    await page.keyboard.press("k");

    // Then the expanded deleted line is selected
    expect(await page.locator("[data-biff-focused]").getAttribute("data-line-index")).toBe("2,2");
  });

  test("u reveals nearby unmodified lines without opening deletions", async ({ page, biff }) => {
    // Given collapsed context around the first hunk
    await page.clock.install();
    await openLongContext(page, biff);
    await page.locator("main").focus();
    await page.mouse.move(0, 0);

    // When context is toggled open
    await page.keyboard.press("u");

    // Then context is readable while deleted blocks stay collapsed
    await expect(page.locator("[data-line]").filter({ hasText: "context 20" })).toBeVisible();
    expect(
      await rowHeights(page.locator('[data-content] > [data-deletion-fold="deletion:42"]')),
    ).toEqual([10]);
  });

  test("Shift+U restores collapsed context when released", async ({ page, biff }) => {
    // Given collapsed unmodified lines
    await page.clock.install();
    await openLongContext(page, biff);
    await page.locator("main").focus();
    await page.mouse.move(0, 0);

    // When a temporary peek ends
    await page.keyboard.down("Shift");
    await page.keyboard.down("U");
    await page.keyboard.up("U");
    await page.keyboard.up("Shift");

    // Then the omitted middle context is hidden again, while surrounding context stays visible
    await expect(page.locator("[data-line]").filter({ hasText: "context 20" })).toHaveCount(0);
    await expect
      .poll(() => rowHeights(page.locator('[data-line][data-line-type="context"]').first()))
      .toEqual([35]);
  });

  test("u recenters the selected line after expanding context", async ({ page, biff }) => {
    // Given collapsed context and an off-center selected hunk
    await page.clock.install();
    await openLongContext(page, biff);
    await page.locator("main").focus();
    await page.mouse.move(0, 0);
    await page.keyboard.press("n");
    await page.locator("main").evaluate((element) => {
      element.scrollTop += 40;
    });
    const focused = page.locator("[data-biff-focused]");

    // When nearby context expands
    await page.keyboard.press("u");
    await expect(page.locator("[data-line]").filter({ hasText: "context 20" })).toBeVisible();

    // Then the selected line returns to the viewport center, allowing one pixel of scroll rounding
    const line = (await focused.boundingBox())!;
    const viewport = (await page.locator("main").boundingBox())!;
    expect(
      Math.abs(line.y + line.height / 2 - viewport.y - viewport.height / 2),
    ).toBeLessThanOrEqual(1);
  });

  test("holding Shift+U reveals context immediately", async ({ page, biff }) => {
    // Given collapsed unmodified lines
    await page.clock.install();
    await openLongContext(page, biff);
    await page.locator("main").focus();
    await page.mouse.move(0, 0);

    // When the reader holds Shift+U
    await page.keyboard.down("Shift");
    await page.keyboard.down("U");

    // Then the previously omitted middle context is readable
    await expect(page.locator("[data-line]").filter({ hasText: "context 20" })).toBeVisible();
  });

  test("u toggles expanded context closed again", async ({ page, biff }) => {
    // Given context expanded with u
    await page.clock.install();
    await openLongContext(page, biff);
    await page.locator("main").focus();
    await page.mouse.move(0, 0);
    await page.keyboard.press("u");

    // When u is pressed again
    await page.keyboard.press("u");

    // Then only the middle context returns to its native collapsed section
    await expect(page.locator("[data-line]").filter({ hasText: "context 20" })).toHaveCount(0);
  });

  test("dragging to select text does not move the review cursor", async ({ page, biff }) => {
    // Given a context row away from the selected addition
    await openDemoReview(page, biff);
    const target = await page.locator('[data-line][data-line-index="5,4"]').boundingBox();

    // When the reader drags across its text
    await page.mouse.move(target!.x + 15, target!.y + 15);
    await page.mouse.down();
    await page.mouse.move(target!.x + 140, target!.y + 15, { steps: 5 });
    await page.mouse.up();

    // Then the original review line stays selected
    expect(await page.locator("[data-biff-focused]").getAttribute("data-line-index")).toBe("3,2");
  });

  test("clicking expanded deleted code keeps its screen position", async ({ page, biff }) => {
    // Given a deletion expanded under the pointer
    await openDemoReview(page, biff);
    const row = page.locator('[data-content] > [data-deletion-fold="deletion:8"]').first();
    await row.hover();
    await page.clock.runFor(50);
    const before = await row.boundingBox();

    // When the reader selects it
    await row.click();

    // Then selecting it does not collapse and reopen the surrounding layout
    expect(Math.abs((await row.boundingBox())!.y - before!.y)).toBeLessThan(1);
  });

  test("the first u keeps the clicked line selected after context loads", async ({
    page,
    biff,
  }) => {
    // Given a selected context line after an omitted section
    await page.clock.install();
    await openLongContext(page, biff);
    await page.locator("[data-line]").filter({ hasText: "context 39" }).click();

    // When the first expansion loads full file contents and renumbers renderer rows
    await page.keyboard.press("u");
    await expect(page.locator("[data-line]").filter({ hasText: "context 20" })).toBeVisible();

    // Then the clicked file line remains selected
    await expect(page.locator("[data-biff-focused]")).toHaveText("context 39");
  });

  test("a newly loaded review starts its code directly below the file picker", async ({
    page,
    biff,
  }) => {
    // Given a newly loaded working-copy review
    await openDemoReview(page, biff);
    // When its first file finishes rendering
    const code = await page.locator("diffs-container").boundingBox();
    const viewport = await page.locator("main").boundingBox();

    // Then only a small reading margin separates the viewport and code
    expect(Math.abs(code!.y - viewport!.y - 8)).toBeLessThan(1);
  });

  test("repeated j presses keep scrolling forward without restarting the animation", async ({
    page,
    biff,
  }) => {
    // Given a line at the lower edge of the follow region with motion enabled
    await page.clock.install();
    await openScrollingReview(page, biff);
    const samples = [await page.locator("main").evaluate((element) => element.scrollTop)];

    // When the reader keeps retargeting before the animation can finish
    for (let repeat = 0; repeat < 8; repeat++) {
      await page.keyboard.press("j");
      await page.clock.runFor(32);
      samples.push(await page.locator("main").evaluate((element) => element.scrollTop));
    }

    // Then repeats continue moving after the initial frame, whose sub-pixel
    // movement can round to zero in scrollTop.
    expect(
      samples.slice(2).every((top, index) => top > samples[index + 1]),
      JSON.stringify(samples),
    ).toBe(true);
  });

  test("smooth navigation settles on the latest line after reversing direction", async ({
    page,
    biff,
  }) => {
    // Given several downward steps still animating
    await page.clock.install();
    await openScrollingReview(page, biff);
    for (let repeat = 0; repeat < 8; repeat++) {
      await page.keyboard.press("j");
      await page.clock.runFor(16);
    }

    // When the reader reverses and releases the keys
    for (let repeat = 0; repeat < 3; repeat++) {
      await page.keyboard.press("k");
      await page.clock.runFor(16);
    }
    await page.clock.runFor(1200);
    const focused = await page.locator("[data-biff-focused]").boundingBox();
    const viewport = await page.locator("main").boundingBox();

    // Then the final line stays near the middle without being forced to its exact center
    expect(
      Math.abs(focused!.y + focused!.height / 2 - viewport!.y - viewport!.height / 2),
    ).toBeLessThanOrEqual(viewport!.height * 0.1 + 1);
  });

  test("manual scrolling cancels an unfinished keyboard animation", async ({ page, biff }) => {
    // Given a keyboard animation in flight
    await page.clock.install();
    await openScrollingReview(page, biff);
    await page.keyboard.press("j");
    await page.clock.runFor(16);

    // When wheel input takes over the reading position
    await page.locator("main").dispatchEvent("wheel", { deltaY: 80 });
    const manual = await page.locator("main").evaluate((element) => {
      element.scrollTop += 80;
      return element.scrollTop;
    });
    await page.clock.runFor(500);

    // Then the old keyboard target no longer pulls the viewport back
    expect(await page.locator("main").evaluate((element) => element.scrollTop)).toBe(manual);
  });

  test("small selection movements near the middle leave the text at rest", async ({
    page,
    biff,
  }) => {
    // Given a centered line with motion enabled
    await page.clock.install();
    await openScrollingReview(page, biff);
    const before = await page.locator("main").evaluate((element) => {
      element.scrollTop += element.clientHeight * 0.1;
      return element.scrollTop;
    });

    // When the reader takes one step within the comfortable reading region
    await page.keyboard.press("j");
    await page.clock.runFor(1200);

    // Then the viewport does not recenter that small movement
    expect(await page.locator("main").evaluate((element) => element.scrollTop)).toBe(before);
  });

  test("a single step beyond the follow region eases in gradually", async ({ page, biff }) => {
    // Given a line at the lower edge of the follow region
    await page.clock.install();
    await openScrollingReview(page, biff);
    const before = await page.locator("main").evaluate((element) => element.scrollTop);

    // When the reader takes one step and the first 96ms elapse
    await page.keyboard.press("j");
    await page.clock.runFor(96);

    // Then most of the line's movement is still ahead, rather than snapping into place
    expect(
      (await page.locator("main").evaluate((element) => element.scrollTop)) - before,
    ).toBeLessThan(12);
  });

  test("holding j rebuilds code only at native window boundaries", async ({ page, biff }) => {
    // Given a highlighted file whose code content is being observed for replacement
    await page.clock.install();
    await openScrollingReview(page, biff);
    await page.locator('[data-line] span[style*="color"]').first().waitFor();
    const mutations = await page.evaluateHandle(() => {
      let changes = 0;
      const observer = new MutationObserver((records) => {
        if (
          records.some(
            (record) =>
              record.type === "childList" &&
              record.target instanceof Element &&
              record.target.hasAttribute("data-content"),
          )
        )
          changes++;
      });
      observer.observe(document.querySelector("diffs-container")!.shadowRoot!, {
        childList: true,
        characterData: true,
        subtree: true,
      });
      return {
        stop() {
          observer.disconnect();
          return changes;
        },
      };
    });

    // When the cursor advances repeatedly through the same rendered file
    for (let repeat = 0; repeat < 20; repeat++) {
      await page.keyboard.press("j");
      await page.clock.runFor(32);
    }

    // Then twenty cursor steps require at most two native window replacements
    expect(await mutations.evaluate((tracker) => tracker.stop())).toBeLessThanOrEqual(2);
    await mutations.dispose();
  });

  test("cursor movement with unchanged nearby folds does not rebuild the renderer", async ({
    page,
    biff,
  }) => {
    // Given nearby deletions are open and the current native window is observed
    await openDemoReview(page, biff);
    await page.keyboard.press("d");
    const mutations = await page.evaluateHandle(() => {
      let changes = 0;
      const observer = new MutationObserver((records) => {
        if (
          records.some(
            (record) =>
              record.target instanceof Element && record.target.hasAttribute("data-content"),
          )
        )
          changes++;
      });
      observer.observe(document.querySelector("diffs-container")!.shadowRoot!, {
        childList: true,
        subtree: true,
      });
      return {
        stop() {
          observer.disconnect();
          return changes;
        },
      };
    });
    // When the cursor moves without changing the effective fold state
    await page.keyboard.press("j");
    await page.keyboard.press("k");
    // Then stable callbacks avoid replacing any source rows
    expect(await mutations.evaluate((tracker) => tracker.stop())).toBe(0);
    await mutations.dispose();
  });
  test("the file rail tags added, deleted, and updated files", async ({ page, biff }) => {
    // Given a new file, a deleted file, and an existing file with only added lines
    // When the review opens
    await openFixtureReview(page, biff, fileStatusPatch);

    // Then each filename has its file-level status, not its hunk's addition/deletion status
    await expect(page.locator(".file-rail .file-change-tag")).toHaveText(["A", "D", "U"]);
  });

  test("the file picker includes file status tags before its filenames", async ({ page, biff }) => {
    // Given added, deleted, and updated files in the review
    await openFixtureReview(page, biff, fileStatusPatch);

    // When opening the file list
    await page.keyboard.press("Control+p");

    // Then its rows expose the same compact file statuses as the rail
    await expect(
      page
        .getByRole("listbox", { name: "Files in this review", exact: true })
        .locator(".file-change-tag"),
    ).toHaveText(["A", "D", "U"]);
  });

  test("file status tags use green, red, and orange for additions, deletions, and updates", async ({
    page,
    biff,
  }) => {
    // Given added, deleted, and updated files in the review
    await openFixtureReview(page, biff, fileStatusPatch);
    await page.locator(".file-rail .file-change-tag").first().waitFor();

    // When reading the tags' rendered colors
    const colors = await page
      .locator(".file-rail .file-change-tag")
      .evaluateAll((tags) => tags.map((tag) => getComputedStyle(tag).color));

    // Then the statuses use mint green, coral red, and amber-orange respectively
    expect(colors).toEqual(["rgb(134, 217, 172)", "rgb(241, 153, 168)", "rgb(245, 185, 113)"]);
  });
});

/** Start at the lower follow boundary so animation tests do not depend on the file-load position. */
async function openScrollingReview(page: Page, biff: Biff) {
  const lines = Array.from({ length: 100 }, (_, index) => `+const value${index} = ${index};`).join(
    "\n",
  );
  await page.clock.resume();
  await openFixtureReview(
    page,
    biff,
    `diff --git a/long.ts b/long.ts\nnew file mode 100644\n--- /dev/null\n+++ b/long.ts\n@@ -0,0 +1,100 @@\n${lines}\n`,
  );
  await page.locator("[data-biff-focused]").waitFor();
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  await page.locator("main").focus();
  for (let step = 0; step < 10; step++) await page.keyboard.press("j");
  await page.locator("main").evaluate((element) => {
    element.scrollTop -= element.clientHeight * 0.1;
  });
  await page.evaluate(async () => {
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
}

/** Open supplied patch data through the working-copy API rather than demo controls. */
async function openFixtureReview(page: Page, biff: Biff, patch: string) {
  await biff.fakes.workingCopies.create.mutate({
    id: "fixture",
    description: "Viewer fixture",
    files: filesFromPatch(patch),
    patch,
  });
  await page.goto("/workspaces/fixture");
  await page.locator("[data-biff-focused]").waitFor();
}

/**
 * Open `demo.diff`, wait for syntax highlighting and fonts, then pause the browser's clock.
 *
 * Tests then advance time themselves. I.e. a test runs the clock for 50 ms to finish a hover delay.
 */
async function openDemoReview(page: Page, biff: Biff) {
  await openFixtureReview(page, biff, demoPatch);
  // Wait for syntax highlighting as well as the native folded rows.
  await page.locator('[data-line] span[style*="color"]').first().waitFor({ state: "attached" });
  // Font swaps resize the viewport; allow its layout observers to run before freezing browser time.
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(requestAnimationFrame);
  });
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1000));
}

/** Supply enough unchanged context for Pierre's native unmodified-lines section. */
async function openLongContext(page: Page, biff: Biff) {
  // Let the native virtualizer mount its first window before freezing animation time.
  await page.clock.resume();
  const context = Array.from({ length: 40 }, (_, index) => `context ${index}\n`).join("");
  await biff.fakes.workingCopies.create.mutate({
    id: "context",
    description: "Context fixture",
    files: {
      "context.txt": {
        before: `old first\n${context}old last\n`,
        after: `new first\n${context}new last\n`,
      },
    },
    patch:
      "diff --git a/context.txt b/context.txt\n--- a/context.txt\n+++ b/context.txt\n@@ -1,2 +1,2 @@\n-old first\n+new first\n context 0\n@@ -41,2 +41,2 @@\n context 39\n-old last\n+new last\n",
  });
  await page.goto("/workspaces/context");
  await expect(page.locator("[data-line]").filter({ hasText: "new first" })).toBeVisible();
  await expect(page.locator("[data-line]").filter({ hasText: "context 20" })).toHaveCount(0);
}

/** Measure rendered rows in Chromium: DOM emulators cannot verify grid collapse. */
async function rowHeights(rows: Locator): Promise<number[]> {
  return rows.evaluateAll((elements) =>
    elements.map((element) => element.getBoundingClientRect().height),
  );
}

/** A new file, a deleted file, and an existing file whose patch contains only additions. */
const fileStatusPatch =
  "diff --git a/added.ts b/added.ts\nnew file mode 100644\n--- /dev/null\n+++ b/added.ts\n@@ -0,0 +1 @@\n+export const added = 1;\n" +
  "diff --git a/deleted.ts b/deleted.ts\ndeleted file mode 100644\n--- a/deleted.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-export const deleted = 1;\n" +
  "diff --git a/updated.ts b/updated.ts\n--- a/updated.ts\n+++ b/updated.ts\n@@ -1 +1,2 @@\n export const existing = 1;\n+export const added = 2;\n";
