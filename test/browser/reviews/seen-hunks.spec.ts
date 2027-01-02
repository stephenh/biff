import type { Page } from "@playwright/test";
import type { FileChange } from "../../fakes/FakeWorkingCopyProvider";
import { activity } from "../fixtures/activity";
import { holdRequests } from "../support/requests";
import { expect, test, type Biff } from "../support/server";
import { syncPullRequest } from "../support/pullRequests";

test.describe("Seen hunks", () => {
  test.use({ viewport: { width: 1600, height: 1000 }, reducedMotion: "reduce" });

  test("opening a PR retains only the focused hunk", async ({ page, biff }) => {
    // Given a PR with several unseen hunks
    await biff.fakes.pullRequests.create.mutate({
      alias: "example/repo/1",
      files: { "first.ts": twoHunks("first", "second"), "second.ts": oneHunk("other file") },
    });

    // When its initial hunk is focused
    await open(page, "pr");

    // Then loading the comparison does not mark every hunk seen
    await expect.poll(() => seenHunks(biff, "pr")).toEqual(["first.ts:1"]);
  });

  test("j/k retain an entered hunk without marking it reviewed", async ({ page, biff }) => {
    // Given a local review focused on the first hunk
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "first.ts": twoHunks("first", "second"), "second.ts": oneHunk("other file") },
    });
    await open(page, "local");

    // When keyboard reading reaches the second hunk
    await page.keyboard.press("j");
    await page.keyboard.press("j");
    await expect.poll(() => seenHunks(biff, "local")).toEqual(["first.ts:1", "first.ts:3"]);

    // Then explicit review completion remains unchanged
    await expect(page.getByLabel("File reviewed", { exact: true })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });

  test("held encounter saves do not block reading or saves in another file", async ({
    page,
    biff,
  }) => {
    // Given a local review whose first hunk is retained
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "first.ts": twoHunks("first", "second"), "second.ts": oneHunk("other file") },
    });
    await open(page, "local");
    await expect.poll(() => seenHunks(biff, "local")).toEqual(["first.ts:1"]);
    // And encounter saves in the first file are held
    const held = await holdRequests(
      page,
      "review.seeHunk",
      (input) => input.identity.path === "first.ts",
    );
    await page.keyboard.press("j");
    await page.keyboard.press("j");

    // When the reader changes files before that save finishes
    await page.keyboard.press("l");

    // Then the other file independently retains its focused hunk
    await expect.poll(() => seenHunks(biff, "local")).toEqual(["first.ts:1", "second.ts:1"]);
    await held.waitForHeld(1);
    await held.release();
  });

  test("PR history works before submitting any review", async ({ page, biff }) => {
    // Given a PR whose first hunk the reader encountered, and no submitted review
    await biff.fakes.pullRequests.create.mutate({
      alias: "example/repo/1",
      files: { "first.ts": twoHunks("first", "second"), "second.ts": oneHunk("other file") },
    });
    await open(page, "pr");
    await expect.poll(() => seenHunks(biff, "pr")).toEqual(["first.ts:1"]);

    // When a push replaces the edits
    await biff.fakes.pushes.create.mutate({
      alias: "example/repo/1",
      files: {
        "first.ts": twoHunks("replacement", "unseen replacement"),
        "second.ts": oneHunk("other file"),
      },
    });
    await syncPullRequest(biff, { repo: "example/repo", number: 1 });
    await page.reload();
    await expect(page.locator("[data-biff-focused]")).toHaveText("replacement");
    await page.getByRole("button", { name: "Historical (1)", exact: true }).click();

    // Then only the previously encountered content is shown
    await expect(historicalDeletions(page)).toHaveText("first");
  });

  test("local history works across iterations without a submitted review", async ({
    page,
    biff,
  }) => {
    // Given a local review whose first hunk the reader encountered
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "first.ts": twoHunks("first", "second"), "second.ts": oneHunk("other file") },
    });
    await open(page, "local");
    await expect.poll(() => seenHunks(biff, "local")).toEqual(["first.ts:1"]);

    // When local work changes and its review is reopened
    await biff.fakes.workingCopies.update.mutate({
      id: "fixture",
      files: {
        "first.ts": twoHunks("replacement", "unseen replacement"),
        "second.ts": oneHunk("other file"),
      },
    });
    await page.reload();
    await expect(page.locator("[data-biff-focused]")).toHaveText("replacement");
    await page.getByRole("button", { name: "Historical (1)", exact: true }).click();

    // Then the local reference pane displays the retained old text
    await expect(historicalDeletions(page)).toHaveText("first");
  });

  test("encountered hunks still present do not appear as historical", async ({ page, biff }) => {
    // Given a local review whose first hunk the reader encountered
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "first.ts": twoHunks("first", "second"), "second.ts": oneHunk("other file") },
    });
    await open(page, "local");
    await expect.poll(() => seenHunks(biff, "local")).toEqual(["first.ts:1"]);

    // When the same comparison is reopened
    await page.reload();
    await page.locator("[data-biff-focused]").waitFor();

    // Then Historical does not duplicate the current code
    await expect(page.getByRole("button", { name: /^Historical/ })).toHaveCount(0);
  });

  test("failed encounter saves remain retryable after leaving the review", async ({
    page,
    biff,
  }) => {
    // Given a local review
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "first.ts": twoHunks("first", "second"), "second.ts": oneHunk("other file") },
    });
    // And its first encounter save is held until after SPA navigation
    const held = await holdRequests(page, "review.seeHunk");
    await open(page, "local");
    await page.getByRole("button", { name: "Biff menu", exact: true }).click();
    await page.getByRole("link", { name: "Working Copies", exact: true }).click();
    // And the save fails after its viewer unmounts
    await held.waitForHeld(1);
    await held.fail("History save unavailable");
    await activity(page, "Activity: 1 operation needs attention").click();
    await page.getByText("History save unavailable", { exact: true }).waitFor();

    // When the retained save intent is retried from global feedback
    await page.getByRole("button", { name: "Retry", exact: true }).click();

    // Then the server retains the original encountered hunk without reopening its viewer
    await expect.poll(() => seenHunks(biff, "local")).toEqual(["first.ts:1"]);
  });

  test("unchanged context does not mark the following hunk seen", async ({ page, biff }) => {
    // Given a local review whose first hunk is retained and whose following hunk is unseen
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "first.ts": twoHunks("first", "second"), "second.ts": oneHunk("other file") },
    });
    await open(page, "local");
    await expect.poll(() => seenHunks(biff, "local")).toEqual(["first.ts:1"]);

    // When the reader focuses only the intervening context line
    await page.keyboard.press("j");
    await page.locator("[data-biff-focused]").filter({ hasText: "middle" }).waitFor();

    // Then context navigation has not retained the next hunk
    expect(await seenHunks(biff, "local")).toEqual(["first.ts:1"]);
  });

  test("clicking a changed row retains its logical hunk", async ({ page, biff }) => {
    // Given a local review whose second hunk is unseen
    await biff.fakes.workingCopies.create.mutate({
      id: "fixture",
      files: { "first.ts": twoHunks("first", "second"), "second.ts": oneHunk("other file") },
    });
    await open(page, "local");
    await expect.poll(() => seenHunks(biff, "local")).toEqual(["first.ts:1"]);

    // When the reader clicks its changed source row
    await page
      .getByRole("main", { name: "Diff reading surface", exact: true })
      .locator('[data-line-type="change-addition"][data-line]')
      .filter({ hasText: "second" })
      .click();

    // Then that hunk is kept just as it would be through keyboard navigation
    await expect.poll(() => seenHunks(biff, "local")).toEqual(["first.ts:1", "first.ts:3"]);
  });
});

/** Both kinds of review share the same Viewer and encounter save. */
async function open(page: Page, source: "local" | "pr"): Promise<void> {
  await page.goto(source === "local" ? "/workspaces/fixture" : "/pr/example/repo/1");
  await expect(page.locator("[data-biff-focused]")).toHaveText("first");
}

/**
 * The hunks the server says the reader has seen in the current comparison, as `path:new line`.
 *
 * The local review is the `fixture` working copy's; the PR is `example/repo/1`.
 */
async function seenHunks(biff: Biff, source: "local" | "pr"): Promise<string[]> {
  let request: Parameters<Biff["api"]["review"]["seenHunks"]["query"]>[0];
  if (source === "local") {
    const review = await biff.api.workingCopies.openDiff.query({ id: "fixture" });
    request = {
      review: { workingCopy: "fixture", id: review.identity!.id },
      head: review.selected.commit_id,
      base: review.base!.commit_id,
    };
  } else {
    const pr = await biff.fakes.pullRequests.read.query({ alias: "example/repo/1" });
    request = {
      review: { repo: "example/repo", number: 1 },
      head: pr.activity.head,
      base: pr.base,
    };
  }
  const seen = await biff.api.review.seenHunks.query(request);
  return seen.hunks.map((hunk) => `${hunk.path}:${hunk.newLine}`).sort();
}

/** Two edits separated by one context line, so j/k navigation stays small and deterministic. */
function twoHunks(first: string, second: string): FileChange {
  return { before: "before\nmiddle\nbefore next\n", after: `${first}\nmiddle\n${second}\n` };
}

/** A one-line file whose line changes from `before` to `line`. */
function oneHunk(line: string): FileChange {
  return { before: "before\n", after: `${line}\n` };
}

/** The historical pane's deleted rows, which hold the old code once it is compared to current code. */
function historicalDeletions(page: Page) {
  return page
    .getByRole("complementary", { name: "Historical hunks", exact: true })
    .locator('[data-line-type="change-deletion"][data-line]');
}
