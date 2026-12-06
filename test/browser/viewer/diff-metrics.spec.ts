import type { Page } from "@playwright/test";
import type { ReviewTimings } from "../../../src/client/viewer/diffMetrics";
import type { FileChange } from "../../fakes/FakeWorkingCopyProvider";
import { expect, test, type Biff } from "../support/server";

// These tests import the viewer's timing module by its source path, and only Vite serves source
// paths. So the page loads from Vite, and its API requests go to the real server.
test.describe("Diff metrics", () => {
  test.use({ viewport: { width: 1600, height: 1100 }, reducedMotion: "reduce" });

  test("unvisited files do not spend time highlighting", async ({ page, biff }) => {
    // Given a review containing two files, with only the first open
    await openThroughVite(page, biff, hunkProgressFiles);

    // When the visible file has finished its first paint
    await expect
      .poll(async () =>
        (await diffTimingSnapshot(page))
          .flatMap((review) => review.samples)
          .some((sample) => sample.phase === "file switch to paint opportunity (inclusive)"),
      )
      .toBe(true);

    // Then highlighting work belongs only to the file the reader opened
    const samples = (await diffTimingSnapshot(page)).flatMap((review) => review.samples);
    expect(
      samples.filter(
        (sample) =>
          sample.file === "second.ts" && sample.phase === "highlight pipeline (inclusive)",
      ),
    ).toEqual([]);
  });

  test("large file switches expose DOM and layout work separately from highlighting", async ({
    page,
    biff,
  }) => {
    // Given a large diff with many separated hunks
    const before = Array.from(
      { length: 1200 },
      (_, index) =>
        `export const item${index} = { amount: ${index}, description: "Item ${index}" };\n`,
    ).join("");
    const after = before
      .split("\n")
      .map((line, index) =>
        index % 16 === 0 ? line.replace(`amount: ${index}`, `amount: ${index + 1}`) : line,
      )
      .join("\n");
    await openThroughVite(page, biff, {
      "large.ts": { before, after },
      "neighbor.ts": { after: "export const neighbor = 1;\n" },
    });
    const samplesBefore = (await diffTimingSnapshot(page)).at(-1)!.samples.length;

    // When navigating away and returning to the large file
    await page.keyboard.press("l");
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "export const neighbor" })
      .waitFor();
    await page.keyboard.press("h");
    await page.locator('.file-stage[aria-busy="false"]').waitFor();
    await expect
      .poll(async () =>
        (await diffTimingSnapshot(page))
          .at(-1)!
          .samples.slice(samplesBefore)
          .some(
            (sample) =>
              sample.file === "large.ts" &&
              sample.phase === "file switch to paint opportunity (inclusive)",
          ),
      )
      .toBe(true);

    // Then diagnostics distinguish highlighting from the other switch stages
    const phases = new Set(
      (await diffTimingSnapshot(page))
        .at(-1)!
        .samples.slice(samplesBefore)
        .filter((sample) => sample.file === "large.ts")
        .map((sample) => sample.phase),
    );
    // Deletion folding happens while projecting rows, so it has no separate post-render phase (accc397).
    const required = [
      "highlight pipeline (inclusive)",
      "DOM commit (inclusive)",
      "HTML serialization",
      "renderer manager setup",
      "renderer render (inclusive)",
      "review and follow-up markers",
      "moved-line markers",
      "comment markers",
      "search painting",
      "scroll and layout (inclusive)",
      "selected-row layout read",
      "file-start layout reads",
      "file ready latency (inclusive)",
      "file switch to paint opportunity (inclusive)",
    ];
    expect([...phases].filter((phase) => required.includes(phase)).sort()).toEqual(
      [...required].sort(),
    );
  });

  test("slide diagnostics distinguish transition preparation from incoming animation playback", async ({
    page,
    biff,
  }) => {
    // Given normal motion and two prepared files
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await openThroughVite(page, biff, hunkProgressFiles);

    // When the next file slides into view
    await page.keyboard.press("l");
    await page.locator("[data-biff-focused]").filter({ hasText: "function secondA()" }).waitFor();
    await page.locator("[data-file-snapshot]").waitFor({ state: "detached" });

    // Then transition preparation belongs to the outgoing file and playback to the incoming file
    await expect
      .poll(async () =>
        (await diffTimingSnapshot(page))
          .flatMap((review) => review.samples)
          .some((sample) => sample.phase === "file slide playback"),
      )
      .toBe(true);
    const samples = (await diffTimingSnapshot(page))
      .flatMap((review) => review.samples)
      .filter(
        (sample) =>
          sample.phase === "file transition preparation" || sample.phase === "file slide playback",
      );
    expect(samples).toMatchObject([
      { file: "first.ts", phase: "file transition preparation", durationMs: expect.any(Number) },
      { file: "second.ts", phase: "file slide playback", durationMs: expect.any(Number) },
    ]);
  });
});

/** Vite's dev server. Playwright's `webServer` starts it for every run. */
const vite = "http://127.0.0.1:5173";

/** Two new files with several functions in each native Git hunk. */
const hunkProgressFiles: Record<string, FileChange> = {
  "first.ts": { after: "function firstA() {}\n\nfunction firstB() {}\n" },
  "second.ts": {
    after: "function secondA() {}\n\nfunction secondB() {}\n\nfunction secondC() {}\n",
  },
};

/**
 * Open the `fixture` working copy's review from Vite, with the page's API answered by the real server.
 *
 * `route.continue` rewrites each `/api` request in the browser's network stack, so the server's
 * streamed subscriptions keep streaming. I.e. `/api/trpc/workingCopies.openDiff` on Vite's port goes to
 * the same path on the worker's server.
 */
async function openThroughVite(
  page: Page,
  biff: Biff,
  files: Record<string, FileChange>,
): Promise<void> {
  await biff.fakes.workingCopies.create.mutate({ id: "fixture", files });
  await page.route(`${vite}/api/**`, (route) =>
    route.continue({ url: route.request().url().replace(vite, biff.origin) }),
  );
  await page.goto(`${vite}/workspaces/fixture`);
  await page.locator("[data-biff-focused]").waitFor();
}

/** Read the same diagnostic buffer that Settings exports, without changing app state. */
async function diffTimingSnapshot(page: Page): Promise<ReviewTimings[]> {
  return page.evaluate(async () => {
    const path = "/src/client/viewer/diffMetrics.ts";
    const module: { diffMetrics: { snapshot(): ReviewTimings[] } } = await import(path);
    return module.diffMetrics.snapshot();
  });
}
