import type { Page } from "@playwright/test";
import { createTwoFilesPatch } from "diff";
import { expect, test, type Biff } from "../support/server";
import { openScrollingReview, openDemoReview } from "../support/diffViewer";

test.describe("viewer", () => {
  // Each test builds its own context and fixture state, so tests can spread across workers and CI shards.
  test.describe.configure({ mode: "parallel" });
  // Keep layout assertions immediate; reduced motion is also a supported UI mode.
  test.use({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" });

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

  test("showing deletions keeps the cursor in view when lines wrap", async ({ page, biff }) => {
    // Given a file of long wrapped lines, whose real heights exceed Pierre's one-line estimates
    // And the file's only change is near its end, where the cursor starts
    const after = wrappedLines(144);
    await openWrappedFile(
      page,
      biff,
      after.replace(wrappedLine(138), `Old ${wrappedLine(138)}`),
      after,
    );
    // And the reader shows the whole file, so Pierre renders and measures the wrapped rows near the cursor
    await page.keyboard.press("u");
    await settleScroll(page);

    // When the reader shows deletions, which changes Pierre's folds
    await page.keyboard.press("d");
    await settleScroll(page);

    // Then the cursor stays in view
    await expect(page.locator("[data-biff-focused]")).toBeInViewport();
  });

  test("hiding wrapped deletions leaves no empty space below the file", async ({ page, biff }) => {
    // Given a file whose middle replaces 30 long wrapped lines with one line
    const after = wrappedLines(60);
    const removed = Array.from({ length: 30 }, (_, index) => `Removed ${wrappedLine(index)}`).join(
      "",
    );
    await openWrappedFile(page, biff, after.replace(wrappedLine(30), removed), after);
    // And the reader shows the whole file, and notes the space below its last row
    await page.keyboard.press("u");
    await settleScroll(page);
    const before = await spaceBelowLastRow(page);
    // And the reader shows deletions, so Pierre measures the wrapped deleted rows
    await page.keyboard.press("d");
    await settleScroll(page);

    // When the reader hides the deletions again
    await page.keyboard.press("d");
    await settleScroll(page);

    // Then the file is no taller than its rows, as before the deletions showed
    expect(Math.abs((await spaceBelowLastRow(page)) - before)).toBeLessThan(2);
  });

  test("a smooth jump past unmeasured wrapped lines ends with the cursor in view", async ({
    page,
    biff,
  }) => {
    // Given a file of long wrapped lines with changes near its start and its end
    const after = wrappedLines(300);
    const before = after
      .replace(wrappedLine(5), `Old ${wrappedLine(5)}`)
      .replace(wrappedLine(290), `Old ${wrappedLine(290)}`);
    await openWrappedFile(page, biff, before, after);
    // And the whole file is shown, with motion enabled
    await page.keyboard.press("u");
    await settleScroll(page);
    await page.emulateMedia({ reducedMotion: "no-preference" });

    // When the reader jumps to the last change, and Pierre measures wrapped rows while the scroll animates past them
    await page.keyboard.press("n");
    await settleScroll(page);

    // Then the cursor, on the last change, ends inside the viewport
    await expect(page.locator("[data-biff-focused]")).toBeInViewport();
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
});

/** A line long enough to wrap in the reading pane, so its real height exceeds Pierre's estimate. */
function wrappedLine(index: number): string {
  return `Line ${index} ${"wraps across the reading pane ".repeat(6)}\n`;
}

/** The text of a file with `count` wrapped lines, numbered from 1. */
function wrappedLines(count: number): string {
  return Array.from({ length: count }, (_, index) => wrappedLine(index + 1)).join("");
}

/** Open a working-copy review of `notes.md`, changed from `before` to `after`. */
async function openWrappedFile(page: Page, biff: Biff, before: string, after: string) {
  await biff.fakes.workingCopies.create.mutate({
    id: "wrapped",
    description: "Wrapped lines",
    files: { "notes.md": { before, after } },
    patch: createTwoFilesPatch("notes.md", "notes.md", before, after, undefined, undefined, {
      context: 3,
    }),
  });
  await page.goto("/workspaces/wrapped");
  await page.locator("[data-biff-focused]").waitFor();
}

/** The pixels between the bottom of the file's last row and the bottom of the scrollable content. */
async function spaceBelowLastRow(page: Page): Promise<number> {
  return page.locator("main").evaluate((element) => {
    const rows = document
      .querySelector("diffs-container")!
      .shadowRoot!.querySelectorAll("[data-content] > [data-line]");
    const last = rows[rows.length - 1].getBoundingClientRect();
    const contentBottom =
      element.getBoundingClientRect().top - element.scrollTop + element.scrollHeight;
    return contentBottom - last.bottom;
  });
}

/**
 * Wait until the viewport's scroll position holds still for 20 frames.
 *
 * `toBeInViewport` retries, so on its own it could pass while an animation carries the
 * target row through the viewport, even if the scroll then stops somewhere else.
 */
async function settleScroll(page: Page) {
  await page.locator("main").evaluate(
    (element) =>
      new Promise<void>((resolve) => {
        let last = element.scrollTop;
        let still = 0;
        function sample() {
          still = element.scrollTop === last ? still + 1 : 0;
          last = element.scrollTop;
          if (still >= 20) resolve();
          else requestAnimationFrame(sample);
        }
        requestAnimationFrame(sample);
      }),
  );
}
