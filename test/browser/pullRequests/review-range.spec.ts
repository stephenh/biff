import type { Page } from "@playwright/test";
import { expect, test, type Biff } from "../support/server";

test.describe("Review range selector", () => {
  test("the inactive PR selector looks like compact text instead of a dropdown", async ({
    page,
    biff,
  }) => {
    // Given a PR with an individual commit available
    await openPullRequest(page, biff);
    // When the toolbar is displayed without interacting with its range
    const picker = page.getByRole("combobox", { name: "PR commit", exact: true });
    // Then the native dropdown arrow is hidden
    await expect(picker).toHaveCSS("appearance", "none");
    await page.screenshot({ path: "/tmp/opencode/biff-compact-review-range.png" });
  });

  test("long commit options do not reserve toolbar space while All changes is selected", async ({
    page,
    biff,
  }) => {
    // Given a PR with a long commit description
    await openPullRequest(page, biff);
    // When the inactive All changes control is measured
    const picker = page.getByRole("combobox", { name: "PR commit", exact: true });
    // Then the visible selection determines its compact width, not the longest option
    expect(await picker.evaluate((select) => select.getBoundingClientRect().width < 100)).toBe(
      true,
    );
  });

  test("clicking the PR range reveals the normal native dropdown", async ({ page, biff }) => {
    // Given the compact range label
    await openPullRequest(page, biff);
    const picker = page.getByRole("combobox", { name: "PR commit", exact: true });
    // When it is clicked
    await picker.click();
    // Then the native dropdown treatment appears for choosing a commit
    await expect(picker).toHaveCSS("appearance", "auto");
    await page.keyboard.press("Escape");
  });

  test("choosing a PR commit returns the selector to compact text", async ({ page, biff }) => {
    // Given the focused native dropdown
    await openPullRequest(page, biff);
    const picker = page.getByRole("combobox", { name: "PR commit", exact: true });
    await picker.focus();
    // When an individual commit is chosen
    await picker.selectOption(head);
    await expect(page).toHaveURL(`${biff.origin}/pr/example/repo/1?commit=${head}`);
    // Then the selected revision is presented as compact text again
    await expect(picker).toHaveCSS("appearance", "none");
  });

  test("keyboard focus exposes the native commit control", async ({ page, biff }) => {
    // Given a compact PR range label
    await openPullRequest(page, biff);
    const picker = page.getByRole("combobox", { name: "PR commit", exact: true });
    // When keyboard focus reaches it
    await picker.focus();
    // Then keyboard users receive the same native dropdown affordance
    await expect(picker).toHaveCSS("appearance", "auto");
  });

  test("the local All changes selector also starts compact", async ({ page, biff }) => {
    // Given a local branch review
    await openWorkingCopy(page, biff);
    // When its range selector is idle
    const picker = page.getByRole("combobox", { name: "Changes", exact: true });
    // Then it uses the same text-link treatment as a PR
    await expect(picker).toHaveCSS("appearance", "none");
  });

  test("choosing a local revision preserves the range and returns to compact text", async ({
    page,
    biff,
  }) => {
    // Given a local branch review with its range control focused
    await openWorkingCopy(page, biff);
    const picker = page.getByRole("combobox", { name: "Changes", exact: true });
    await picker.focus();
    // When a local revision is chosen
    await picker.selectOption(change);
    await expect(page).toHaveURL(
      `${biff.origin}/workspaces/fixture?bookmark=feature&changes=${change}&follow=1`,
    );
    // Then the local selector collapses without trapping keyboard focus
    await expect(picker).toHaveCSS("appearance", "none");
  });

  test("the commit picker fits on a narrow screen when the reader views one commit", async ({
    page,
    biff,
  }) => {
    // Given a narrow viewport
    await page.setViewportSize({ width: 540, height: 900 });
    // And a PR
    await openPullRequest(page, biff);
    // When the reader opens one commit
    await page.goto(`/pr/example/repo/1?commit=${head}`);
    const picker = page.getByRole("combobox", { name: "PR commit", exact: true });
    // Then the commit picker is on screen
    await expect(picker).toBeInViewport({ ratio: 1 });
  });

  test("focusing the commit picker leaves the title its width", async ({ page, biff }) => {
    // Given an iPad mini in portrait
    await page.setViewportSize({ width: 744, height: 1133 });
    // And a reader viewing one commit, which has a long message
    await openPullRequest(page, biff);
    await page.goto(`/pr/example/repo/1?commit=${head}`);
    const picker = page.getByRole("combobox", { name: "PR commit", exact: true });
    await expect(picker.locator("option")).toHaveCount(3);
    const title = page.locator(".review-title");
    const width = (await title.boundingBox())!.width;
    // When the picker gets focus
    await picker.focus();
    // Then the title loses at most a few pixels, to the picker's border and padding
    expect((await title.boundingBox())!.width).toBeGreaterThan(width - 10);
  });

  test("a PR with one commit has no commit picker while the reader views all changes", async ({
    page,
    biff,
  }) => {
    // Given a PR with one commit
    await biff.fakes.pullRequests.create.mutate({
      alias: "example/repo/2",
      title: "Change one line",
      files: { "a.ts": { after: "y;\n" } },
    });
    // When its review opens
    await page.goto("/pr/example/repo/2");
    await page.locator("[data-biff-focused]").waitFor();
    // Then the header has no commit picker
    await expect(page.getByRole("combobox", { name: "PR commit", exact: true })).toHaveCount(0);
  });

  test("the commit picker sits beside the review's progress", async ({ page, biff }) => {
    // Given a PR with two commits
    // When its review opens
    await openPullRequest(page, biff);
    // Then the picker is on screen, in the same group as the active time and the progress
    await expect(
      page
        .locator(".review-progress-group")
        .getByRole("combobox", { name: "PR commit", exact: true }),
    ).toBeInViewport({ ratio: 1 });
  });

  test("the local range appears immediately after the working-copy name", async ({
    page,
    biff,
  }) => {
    // Given a local branch review
    await openWorkingCopy(page, biff);
    // When its metadata row is displayed
    const picker = page.locator(".review-metadata > .muted + .review-range-select");
    // Then All changes follows the working-copy name
    await expect(picker).toHaveAccessibleName("Changes");
  });

  test("the local base follows All changes in the metadata row", async ({ page, biff }) => {
    // Given a working-copy review based on trunk
    await openWorkingCopy(page, biff);
    // When its metadata row is displayed
    const baseLabel = page.locator(".review-metadata > .review-range-select + span");
    // Then the base sits immediately after the range selector
    await expect(baseLabel).toHaveText("Base: trunk");
    await page.screenshot({ path: "/tmp/opencode/biff-local-review-metadata.png" });
  });

  test("the local commit follows the base in the metadata row", async ({ page, biff }) => {
    // Given a working-copy review at a known commit
    const copy = await openWorkingCopy(page, biff);
    // When its metadata row is displayed
    const commitLabel = page.locator(".review-metadata > .review-range-select + span + span");
    // Then the abbreviated commit stays beside the base rather than in the action toolbar
    await expect(commitLabel).toHaveText(copy.selected.commit_id.slice(0, 8));
  });

  test("local metadata fits within a narrow toolbar", async ({ page, biff }) => {
    // Given a narrow screen
    await page.setViewportSize({ width: 540, height: 900 });
    // When a working-copy review displays its range, base, and commit
    await openWorkingCopy(page, biff);
    await page.getByRole("combobox", { name: "Changes", exact: true }).waitFor();
    // Then the toolbar fits without horizontal overflow
    expect(
      await page
        .locator(".source-toolbar")
        .evaluate((toolbar) => toolbar.scrollWidth <= toolbar.clientWidth),
    ).toBe(true);
    await page.screenshot({ path: "/tmp/opencode/biff-local-review-metadata-narrow.png" });
  });

  test("a narrow window shows the whole base and commit when the reader scrolls their row", async ({
    page,
    biff,
  }) => {
    // Given a working-copy review on a narrow screen
    await page.setViewportSize({ width: 400, height: 900 });
    const copy = await openWorkingCopy(page, biff);
    const base = page.locator(".review-metadata").getByText("Base: trunk");
    // When the reader scrolls the row to its end
    const commit = page
      .locator(".review-metadata")
      .getByText(copy.selected.commit_id.slice(0, 8), { exact: true });
    await commit.scrollIntoViewIfNeeded();
    // Then the row shows the whole commit
    expect(await commit.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    // And it doesn't shorten the base
    expect(await base.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  });

  test("the linked bookmark URL lets the server derive the PR base", async ({ page, biff }) => {
    // Given a working copy whose `feature` bookmark has been reviewed in Biff
    const files = { "a.ts": { before: "old\n", after: "new\n" } };
    const copy = await biff.fakes.workingCopies.create.mutate({ id: "fixture", files });
    await biff.api.workingCopies.openDiff.query({ id: "fixture" });
    // And a PR whose head is that bookmark's tip. Reading the PR links its review to the bookmark's.
    await biff.fakes.pullRequests.create.mutate({
      alias: "example/repo/1",
      title: "Keep the review toolbar quiet",
      head: copy.selected.commit_id,
      files,
    });
    await biff.api.pr.openDiff.query({ pr: { repo: "example/repo", number: 1 } });
    await page.goto("/pr/example/repo/1");

    // When opening the review options
    await page.getByLabel("Review options", { exact: true }).click();

    // Then navigation explicitly retains the PR's base rather than guessing from local bookmarks
    await expect(
      page.getByRole("link", { name: "Open linked bookmark ↗", exact: true }),
    ).toHaveAttribute("href", "/workspaces/fixture?bookmark=feature&changes=all");
  });
});

/** The PR's first commit, which is its head until `openPullRequest` pushes a second one. */
const head = "a".repeat(40);
/** The working copy's change ID, which `FakeWorkingCopyProvider` gives every working copy. */
const change = "k".repeat(32);

/**
 * Open a PR with two commits, because a PR with one has no commit picker.
 *
 * The first commit has a long message, which the picker lists.
 */
async function openPullRequest(page: Page, biff: Biff): Promise<void> {
  await biff.fakes.pullRequests.create.mutate({
    alias: "example/repo/1",
    title: "Keep the review toolbar quiet",
    head,
    commitMessage:
      "A deliberately long commit description that should not widen the inactive All changes control",
    files: {},
  });
  await biff.fakes.pushes.create.mutate({ alias: "example/repo/1", files: {} });
  await page.goto("/pr/example/repo/1");
}

/** Open a working copy's review of its `feature` bookmark, based on `trunk`. */
async function openWorkingCopy(page: Page, biff: Biff) {
  const copy = await biff.fakes.workingCopies.create.mutate({
    id: "fixture",
    name: "Local fixture",
    baseLabel: "trunk",
    description: "A deliberately long local commit description",
    files: {},
  });
  await page.goto("/workspaces/fixture");
  return copy;
}
