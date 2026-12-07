import { expect, test } from "../support/server";
import { openDemoReview } from "../support/diffViewer";

test.describe("viewer", () => {
  // Each test builds its own context and fixture state, so tests can spread across workers and CI shards.
  test.describe.configure({ mode: "parallel" });
  // Keep layout assertions immediate; reduced motion is also a supported UI mode.
  test.use({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" });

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
});
