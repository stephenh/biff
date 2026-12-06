import { readFile } from "node:fs/promises";
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
  type Route,
} from "@playwright/test";
import type { LocalReview } from "../../../src/shared/types";
import { createTwoFilesPatch } from "diff";
import { parsePatchFiles, type FileDiffMetadata } from "@pierre/diffs";
import type { ReviewTimings } from "../../../src/client/viewer/diffMetrics";
import { fakeApi, serveContents, type ApiHandlers } from "../fixtures/fakeApi";

const head = "a".repeat(40);
interface FixtureState {
  patch: string;
}

test.describe("integration", () => {
  // Each test builds its own context and fixture state, so tests can spread across workers and CI shards.
  test.describe.configure({ mode: "parallel" });

  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let state: FixtureState;
  let api: ApiHandlers;
  const url = "http://127.0.0.1:5173";

  // Playwright's webServer runs Vite; each test opens its own context in the worker's browser.
  test.beforeAll(({ browser: shared }) => {
    browser = shared;
  });
  test.beforeEach(async () => {
    state = {
      patch: await readFile(new URL("../../fixtures/demo.diff", import.meta.url), "utf8"),
    };
    context = await browser.newContext({
      viewport: { width: 1600, height: 1100 },
      reducedMotion: "reduce",
    });
    await context.route("**/api/**", (route) => fixtureResponse(route));
    api = await fakeApi(context);
    // Source for any file in the fixture patch, as the server reads it from GitHub or the working copy.
    serveContents(api, (path) => {
      const sources = patchSources(state.patch, path);
      if (!sources) throw new Error("File is not in the fixture patch");
      return sources;
    });
    Object.assign(api, {
      "workspaces.review": () => localReview(state),
      // Reads that every review makes; empty answers keep unrelated failures out of Activity.
      "review.symbols": (input) => ({
        symbols: [],
        completed: input.files.length,
        total: input.files.length,
        state: "complete",
        errors: [],
      }),
      "workspaces.list": () => [{ id: "project", name: "project", path: "/repositories/project" }],
    } satisfies Partial<ApiHandlers>);
    page = await context.newPage();
  });
  test.afterEach(async () => {
    await context.close();
  });

  test("unvisited files do not spend time highlighting", async () => {
    // Given a review containing two files, with only the first open
    state.patch = hunkProgressPatch();
    await page.goto(`${url}/workspaces/project`);
    await page.locator("[data-biff-focused]").waitFor();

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

  test("large file switches expose DOM and layout work separately from highlighting", async () => {
    // Given a large diff with many separated hunks
    const oldSource = Array.from(
      { length: 1200 },
      (_, index) =>
        `export const item${index} = { amount: ${index}, description: "Item ${index}" };\n`,
    ).join("");
    const newSource = oldSource
      .split("\n")
      .map((line, index) =>
        index % 16 === 0 ? line.replace(`amount: ${index}`, `amount: ${index + 1}`) : line,
      )
      .join("\n");
    state.patch =
      createTwoFilesPatch("large.ts", "large.ts", oldSource, newSource) +
      createTwoFilesPatch("/dev/null", "neighbor.ts", "", "export const neighbor = 1;\n");
    await page.goto(`${url}/workspaces/project`);
    await page.locator("[data-biff-focused]").waitFor();
    const before = (await diffTimingSnapshot(page)).at(-1)!.samples.length;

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
          .samples.slice(before)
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
        .samples.slice(before)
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

  test("slide diagnostics distinguish transition preparation from incoming animation playback", async () => {
    // Given normal motion and two prepared files
    await page.emulateMedia({ reducedMotion: "no-preference" });
    state.patch = hunkProgressPatch();
    await page.goto(`${url}/workspaces/project`);
    await page.locator("[data-biff-focused]").waitFor();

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

/** Read the same diagnostic buffer that Settings exports, without changing app state. */
async function diffTimingSnapshot(page: Page): Promise<ReviewTimings[]> {
  return page.evaluate(async () => {
    const path = "/src/client/viewer/diffMetrics.ts";
    const module: { diffMetrics: { snapshot(): ReviewTimings[] } } = await import(path);
    return module.diffMetrics.snapshot();
  });
}

/** Put multiple semantic hunks inside each native Git hunk so picker counts match review stops. */
function hunkProgressPatch(): string {
  return (
    createTwoFilesPatch(
      "/dev/null",
      "first.ts",
      "",
      "function firstA() {}\n\nfunction firstB() {}\n",
    ) +
    createTwoFilesPatch(
      "/dev/null",
      "second.ts",
      "",
      "function secondA() {}\n\nfunction secondB() {}\n\nfunction secondC() {}\n",
    )
  );
}

/** Fail any plain HTTP request the fixture does not expect; browser tests never post to a real PR. */
async function fixtureResponse(route: Route) {
  await route.fulfill({
    status: 404,
    contentType: "application/json",
    body: JSON.stringify({
      error: `Unknown fixture route ${new URL(route.request().url()).pathname}`,
    }),
  });
}

/** The project working copy's review of the fixture patch. */
function localReview(state: FixtureState): LocalReview {
  const revision = {
    commit_id: head,
    change_id: "qwertyui",
    description: "Update project",
    author: { name: "Reviewer", email: "reviewer@example.com", timestamp: "2026-10-15T00:00:00Z" },
  };
  return {
    workspace: { id: "project", name: "project", path: "/repositories/project" },
    revisions: [revision],
    selected: revision,
    patch: state.patch,
  };
}

/** Serve full sources that agree with the fixture patch, so loading source never fails in the background. */
function patchSources(patch: string, path: string) {
  const file = parsePatchFiles(patch, undefined, true)
    .flatMap((entry) => entry.files)
    .find((entry) => entry.name === path);
  if (!file) return;
  return {
    oldFile: { name: file.prevName ?? file.name, contents: patchSide(file, "deletion") },
    newFile: { name: file.name, contents: patchSide(file, "addition") },
  };
}

/**
 * Rebuild one side of a file from its hunks.
 *
 * The patch does not say what lies between hunks, so those lines are blank. That keeps every hunk at its
 * own line numbers; the file ends where its last hunk ends.
 */
function patchSide(file: FileDiffMetadata, side: "deletion" | "addition"): string {
  const lines: string[] = [];
  for (const section of file.hunks) {
    while (lines.length < section[`${side}Start`] - 1) lines.push("\n");
    lines.push(
      ...file[`${side}Lines`].slice(
        section[`${side}LineIndex`],
        section[`${side}LineIndex`] + section[`${side}Count`],
      ),
    );
  }
  return lines.join("");
}
