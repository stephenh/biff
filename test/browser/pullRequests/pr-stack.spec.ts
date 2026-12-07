import type { PullRequestInput } from "../../support/testRouter";
import { parsePatchFiles } from "@pierre/diffs";
import { identifyHunks } from "../../../src/shared/diffs/hunkIdentity";
import type { FileChange } from "../../fakes/FakeWorkingCopyProvider";
import { holdRequests } from "../support/requests";
import { expect, test, type Biff } from "../support/server";

/** A stack of three PRs, each based on the branch of the one before. */
const linear = [
  stackPull(11, "Add the storage layer", "main", "first"),
  stackPull(22, "Expose the review API", "first", "second"),
  stackPull(33, "Build the review interface", "second", "third"),
];
/** The same stack, with a second PR on the middle PR's branch. */
const forked = [...linear, stackPull(44, "Add a second interface", "second", "fourth")];

test.describe("PR stack navigation", () => {
  test("one click reveals every PR title", async ({ page, biff }) => {
    // Given the middle PR in a three-PR stack
    await createPullRequests(biff, linear);
    await page.goto("/pr/example/repo/22");

    // When the stack control is clicked once
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();

    // Then the entire stack is readable without opening a second control
    await expect(page.locator(".pr-stack-list .pr-stack-title")).toHaveText(
      linear.map((pr) => pr.title!),
    );
  });

  test("the current PR is identified and focused", async ({ page, biff }) => {
    // Given the middle PR
    await createPullRequests(biff, linear);
    await page.goto("/pr/example/repo/22");

    // When its stack is opened
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();

    // Then focus starts on the highlighted current PR
    await expect(page.locator('.pr-stack-list a[aria-current="page"]')).toBeFocused();
  });

  test("a PR in the list opens directly", async ({ page, biff }) => {
    // Given the stack list
    await createPullRequests(biff, linear);
    await page.goto("/pr/example/repo/22");
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();

    // When another PR title is clicked
    await page
      .locator(".pr-stack-list")
      .getByRole("link")
      .filter({ hasText: "Add the storage layer" })
      .click();

    // Then that PR is opened
    await expect(page).toHaveURL("/pr/example/repo/11");
  });

  test("next navigates without opening the list", async ({ page, biff }) => {
    // Given the middle PR
    await createPullRequests(biff, linear);
    await page.goto("/pr/example/repo/22");

    // When the next arrow is clicked
    await page.getByRole("link", { name: "Next PR in stack", exact: true }).click();

    // Then the next PR is opened
    await expect(page).toHaveURL("/pr/example/repo/33");
  });

  test("previous navigates without opening the list", async ({ page, biff }) => {
    // Given the middle PR
    await createPullRequests(biff, linear);
    await page.goto("/pr/example/repo/22");

    // When the previous arrow is clicked
    await page.getByRole("link", { name: "Previous PR in stack", exact: true }).click();

    // Then the preceding PR is opened
    await expect(page).toHaveURL("/pr/example/repo/11");
  });

  test("the base PR has no previous action", async ({ page, biff }) => {
    // Given the base of the stack
    await createPullRequests(biff, linear);
    await page.goto("/pr/example/repo/11");

    // When its stack navigation loads
    await page.getByRole("navigation", { name: "PR stack", exact: true }).waitFor();

    // Then the previous arrow is disabled
    await expect(
      page.getByRole("button", { name: "Previous PR in stack", exact: true }),
    ).toBeDisabled();
  });

  test("the top PR has no next action", async ({ page, biff }) => {
    // Given the top of the stack
    await createPullRequests(biff, linear);
    await page.goto("/pr/example/repo/33");

    // When its stack navigation loads
    await page.getByRole("navigation", { name: "PR stack", exact: true }).waitFor();

    // Then the next arrow is disabled
    await expect(
      page.getByRole("button", { name: "Next PR in stack", exact: true }),
    ).toBeDisabled();
  });

  test("Escape returns focus to the stack control", async ({ page, biff }) => {
    // Given the open stack list
    await createPullRequests(biff, linear);
    await page.goto("/pr/example/repo/22");
    const trigger = page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true });
    await trigger.click();
    await expect(page.locator('.pr-stack-list a[aria-current="page"]')).toBeFocused();

    // When the list is dismissed
    await page.keyboard.press("Escape");

    // Then keyboard navigation resumes at its trigger
    await expect(trigger).toBeFocused();
  });

  test("arrow keys and Enter open a neighboring PR", async ({ page, biff }) => {
    // Given keyboard focus on the current PR in the list
    await createPullRequests(biff, linear);
    await page.goto("/pr/example/repo/22");
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();
    await expect(page.locator('.pr-stack-list a[aria-current="page"]')).toBeFocused();

    // When the reader moves down and activates the next link
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");

    // Then the next PR opens
    await expect(page).toHaveURL("/pr/example/repo/33");
  });

  test("an outside click dismisses the list", async ({ page, biff }) => {
    // Given an open stack list
    await createPullRequests(biff, linear);
    await page.goto("/pr/example/repo/22");
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();

    // When the reader clicks outside
    await page.locator(".source-toolbar").click({ position: { x: 5, y: 5 } });

    // Then the popover is dismissed
    await expect(page.getByRole("dialog", { name: "PR stack · 3 PRs", exact: true })).toBeHidden();
  });

  test("the stack list fits a narrow viewport", async ({ page, biff }) => {
    // Given a PR viewed on a narrow screen
    await createPullRequests(biff, linear);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/pr/example/repo/22");

    // When the stack list opens beside its trigger
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();

    // Then the complete chooser remains inside the viewport
    await expect(
      page.getByRole("dialog", { name: "PR stack · 3 PRs", exact: true }),
    ).toBeInViewport({ ratio: 1 });
  });

  test("a pre-fork file deep link shows only the shared linear chain", async ({ page, biff }) => {
    // Given a stack that splits above the current PR
    await createPullRequests(biff, forked);
    await page.goto("/pr/example/repo/11/f/graphql-codegen-joist.mjs");

    // When its stack selector is opened
    await page.getByRole("button", { name: "Stack: PR 1 of 2", exact: true }).click();

    // Then child stacks are not shown in the pre-fork PR
    await expect(page.locator(".pr-stack-list .pr-stack-title")).toHaveText([
      "Add the storage layer",
      "Expose the review API",
    ]);
  });

  test("the shared chain ends where child stacks split", async ({ page, biff }) => {
    // Given the PR where the stack splits
    await createPullRequests(biff, forked);
    await page.goto("/pr/example/repo/22");

    // When its stack navigation loads
    await page.getByRole("button", { name: "Stack: PR 2 of 2", exact: true }).waitFor();

    // Then neither child stack is offered as the next PR
    await expect(
      page.getByRole("button", { name: "Next PR in stack", exact: true }),
    ).toBeDisabled();
  });

  test("previous from a branch tip opens its parent, not a sibling", async ({ page, biff }) => {
    // Given the second tip of a branching stack
    await createPullRequests(biff, forked);
    await page.goto("/pr/example/repo/44");

    // When the previous arrow is clicked
    await page.getByRole("link", { name: "Previous PR in stack", exact: true }).click();

    // Then navigation follows the dependency instead of a sibling stack
    await expect(page).toHaveURL("/pr/example/repo/22");
  });

  test("a branch tip does not offer its sibling as the next PR", async ({ page, biff }) => {
    // Given the first tip of a branching stack
    await createPullRequests(biff, forked);
    await page.goto("/pr/example/repo/33");

    // When its stack navigation loads
    await page.getByRole("navigation", { name: "PR stack", exact: true }).waitFor();

    // Then a sibling is not presented as a descendant
    await expect(
      page.getByRole("button", { name: "Next PR in stack", exact: true }),
    ).toBeDisabled();
  });

  test("an unambiguous next PR remains one click away in a branching stack", async ({
    page,
    biff,
  }) => {
    // Given a PR below the fork
    await createPullRequests(biff, forked);
    await page.goto("/pr/example/repo/11");

    // When its next arrow is clicked
    await page.getByRole("link", { name: "Next PR in stack", exact: true }).click();

    // Then the unique child opens directly
    await expect(page).toHaveURL("/pr/example/repo/22");
  });

  test("a child stack includes shared ancestors but not its sibling", async ({ page, biff }) => {
    // Given the second child stack after a split
    await createPullRequests(biff, forked);
    await page.goto("/pr/example/repo/44");

    // When its linear stack is opened
    await page.getByRole("button", { name: "Stack: PR 3 of 3", exact: true }).click();

    // Then the path includes only this child and the shared ancestors
    await expect(page.locator(".pr-stack-list .pr-stack-title")).toHaveText([
      "Add the storage layer",
      "Expose the review API",
      "Add a second interface",
    ]);
  });

  test("child stack rows remain flat", async ({ page, biff }) => {
    // Given a PR after a split
    await createPullRequests(biff, forked);
    await page.goto("/pr/example/repo/44");

    // When its stack is opened
    await page.getByRole("button", { name: "Stack: PR 3 of 3", exact: true }).click();

    // Then the child has the same standard row padding as a linear stack
    await expect(page.locator('.pr-stack-list a[aria-current="page"]')).toHaveCSS(
      "padding-inline-start",
      "10px",
    );
  });

  test("another reviewer's approval uses the title's blue check", async ({ page, biff }) => {
    // Given another reviewer approved a neighboring PR
    await createPullRequests(biff, linear);
    await biff.fakes.reviews.create.mutate({
      alias: "example/repo/11",
      author: "other",
      state: "APPROVED",
    });

    await saveStatus(biff, 11);
    await page.goto("/pr/example/repo/22");

    // When the stack is opened
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();

    // Then its approval has the same actor and color as PR titles
    await expect(
      page.locator(".pr-stack-list").getByRole("img", { name: "Approved by @other", exact: true }),
    ).toHaveCSS("color", "rgb(130, 180, 255)");
  });

  test("the current PR reuses my title approval", async ({ page, biff }) => {
    // Given my approval on the current PR
    await createPullRequests(biff, linear);
    await biff.fakes.reviews.create.mutate({
      alias: "example/repo/22",
      author: "reviewer",
      state: "APPROVED",
    });
    await biff.fakes.pullRequests.update.mutate({
      alias: "example/repo/22",
      reviewDecision: "APPROVED",
    });

    await saveStatus(biff, 22);
    await page.goto("/pr/example/repo/22");

    // When its stack opens
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();

    // Then my approval uses the same stronger green as the title
    await expect(
      page
        .locator(".pr-stack-list")
        .getByRole("img", { name: "You approved this PR", exact: true }),
    ).toHaveCSS("color", "rgb(54, 208, 120)");
  });

  test("neighbor status requests wait until the stack opens", async ({ page, biff }) => {
    // Given a closed stack and observable neighbor status requests
    await createPullRequests(biff, linear);
    const requests: number[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname === "/api/trpc/pr.status")
        requests.push(JSON.parse(url.searchParams.get("input")!).pr.number);
    });

    // When the PR and its title status have loaded without opening the stack
    const loaded = page.waitForResponse((response) =>
      response.url().includes("/api/trpc/pr.status"),
    );
    await page.goto("/pr/example/repo/22");
    await loaded;
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).waitFor();

    // Then only the current title requested status
    expect([...new Set(requests)]).toEqual([22]);
  });

  test("failed checks are actionable without navigating away from the current PR", async ({
    page,
    biff,
  }) => {
    // Given failing CI on a neighboring PR
    await createPullRequests(biff, linear);
    await biff.fakes.checks.create.mutate({
      alias: "example/repo/11",
      name: "Tests",
      url: "https://ci.example/tests",
    });

    await saveStatus(biff, 11);
    await page.goto("/pr/example/repo/22");
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();

    // When its CI cross is clicked
    await page
      .locator(".pr-stack-list")
      .getByRole("button", { name: "CI failing", exact: true })
      .click();

    // Then the existing provider chooser opens inside the stack
    await expect(page.getByRole("link", { name: "Tests", exact: true })).toHaveAttribute(
      "href",
      "https://ci.example/tests",
    );
  });

  test("stored hunk progress appears in the right-hand column", async ({ page, biff }) => {
    // Given a stack whose first PR has seven hunks, three of them reviewed
    await createPullRequests(biff, [
      { ...linear[0], files: changes(["a", "b", "c", "d", "e", "f", "g"]) },
      ...linear.slice(1),
    ]);
    await approveHunks(biff, 11, 3);
    // And no comparison for its neighbors, which nobody has opened
    await page.goto("/pr/example/repo/22");

    // When its stack opens
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();

    // Then known progress is shown without inventing counts for unvisited PRs
    const progress = page.locator(".pr-stack-progress > span");
    await expect(progress.nth(0)).toHaveText("3/7");
    await expect(progress.nth(2)).toHaveText("—");
  });

  test("pending re-review takes precedence over the old approval in the stack", async ({
    page,
    biff,
  }) => {
    // Given a neighboring PR requested another review after my approval
    await createPullRequests(biff, linear);
    await biff.fakes.reviews.create.mutate({
      alias: "example/repo/11",
      author: "reviewer",
      state: "APPROVED",
      submittedAt: "2026-01-01T00:00:00Z",
    });
    await biff.fakes.pullRequests.update.mutate({
      alias: "example/repo/11",
      reviewDecision: "APPROVED",
      reviewRequested: true,
    });

    await saveStatus(biff, 11);
    await page.goto("/pr/example/repo/22");

    // When its stack opens
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();

    // Then the existing redo indicator replaces the completed approval
    await expect(
      page.locator(".pr-stack-list").getByRole("img", { name: "Re-review requested", exact: true }),
    ).toHaveText("↻");
  });

  test("approval checks stay aligned whether CI is failing or passing", async ({ page, biff }) => {
    // Given approvals on two PRs, only one of which has failing CI
    await createPullRequests(biff, linear);
    await biff.fakes.reviews.create.mutate({
      alias: "example/repo/11",
      author: "other",
      state: "APPROVED",
    });
    await biff.fakes.pullRequests.update.mutate({
      alias: "example/repo/11",
      reviewDecision: "APPROVED",
    });
    await biff.fakes.reviews.create.mutate({
      alias: "example/repo/22",
      author: "reviewer",
      state: "APPROVED",
    });
    await biff.fakes.pullRequests.update.mutate({
      alias: "example/repo/22",
      reviewDecision: "APPROVED",
      checks: "Failing",
    });

    await saveStatus(biff, 11);
    await saveStatus(biff, 22);
    await page.goto("/pr/example/repo/22");

    // When the stack shows both statuses
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();
    const list = page.locator(".pr-stack-list");
    await list.getByRole("button", { name: "CI failing", exact: true }).waitFor();
    const other = await list
      .getByRole("img", { name: "Approved by @other", exact: true })
      .boundingBox();
    const mine = await list
      .getByRole("img", { name: "You approved this PR", exact: true })
      .boundingBox();

    // Then the CI cross does not move the approval into another column
    expect(other!.x).toBeCloseTo(mine!.x, 1);
  });

  test("CI crosses stay aligned whether a PR has an approval or not", async ({ page, biff }) => {
    // Given two failing PRs, only one of which has an approval
    await createPullRequests(biff, linear);
    await biff.fakes.reviews.create.mutate({
      alias: "example/repo/11",
      author: "other",
      state: "APPROVED",
    });
    await biff.fakes.pullRequests.update.mutate({
      alias: "example/repo/11",
      reviewDecision: "APPROVED",
      checks: "Failing",
    });
    await biff.fakes.pullRequests.update.mutate({ alias: "example/repo/22", checks: "Failing" });

    await saveStatus(biff, 11);
    await saveStatus(biff, 22);
    await page.goto("/pr/example/repo/22");

    // When both failing statuses are visible in the stack
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();
    const failures = page
      .locator(".pr-stack-list")
      .getByRole("button", { name: "CI failing", exact: true });
    await failures.nth(1).waitFor();
    const first = await failures.nth(0).boundingBox();
    const second = await failures.nth(1).boundingBox();

    // Then the missing approval leaves its column empty rather than moving CI
    expect(first!.x).toBeCloseTo(second!.x, 1);
  });

  test("loading status does not change the space available for a PR title", async ({
    page,
    biff,
  }) => {
    // Given a neighboring PR whose status request is held
    await createPullRequests(biff, linear);
    await biff.fakes.reviews.create.mutate({
      alias: "example/repo/11",
      author: "other",
      state: "APPROVED",
    });
    await biff.fakes.pullRequests.update.mutate({
      alias: "example/repo/11",
      reviewDecision: "APPROVED",
      checks: "Failing",
    });

    await saveStatus(biff, 11);
    const held = await holdRequests(page, "pr.status", (input) => input.pr.number === 11);
    await page.goto("/pr/example/repo/22");
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();
    const link = page.locator(".pr-stack-row > a").first();
    await page.locator(".pr-stack-status").first().waitFor({ state: "attached" });
    const before = await link.boundingBox();

    // When the approval and CI failure arrive
    await held.waitForHeld(1);
    await held.release();
    await page
      .locator(".pr-stack-list")
      .getByRole("button", { name: "CI failing", exact: true })
      .waitFor();
    const after = await link.boundingBox();

    // Then both columns were already reserved before loading finished
    expect(after!.width).toBeCloseTo(before!.width, 1);
  });

  test("j continues stack navigation from the help button", async ({ page, biff }) => {
    // Given the middle PR is selected and focus moved to stack help
    await createPullRequests(biff, linear);
    await page.goto("/pr/example/repo/22");
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "PR stack · 3 PRs", exact: true });
    await dialog.getByRole("button", { name: "Keyboard shortcuts", exact: true }).click();

    // When the reader navigates without first returning focus to a PR link
    await page.keyboard.press("j");

    // Then selection advances from the current PR
    await expect(page.locator(".pr-stack-row > a").nth(2)).toBeFocused();
  });

  test("the stack ring shows the PR's overall hunk completion", async ({ page, biff }) => {
    // Given a neighboring PR with four hunks, one of them reviewed
    await createPullRequests(biff, [
      { ...linear[0], files: changes(["a", "b", "c", "d"]) },
      ...linear.slice(1),
    ]);
    await approveHunks(biff, 11, 1);
    await page.goto("/pr/example/repo/22");

    // When its stack opens
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();

    // Then the shared ring is one quarter complete
    await expect(
      page
        .locator(".pr-stack-list")
        .getByRole("img", { name: "1 of 4 hunks reviewed", exact: true })
        .first()
        .locator(".progress-fill"),
    ).toHaveAttribute("stroke-dashoffset", "75");
  });

  test("unknown PR progress does not appear completed", async ({ page, biff }) => {
    // Given a stack without cached comparisons
    await createPullRequests(biff, linear);
    await page.goto("/pr/example/repo/22");

    // When its stack opens
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();

    // Then unavailable progress has an empty ring rather than a completed zero total
    await expect(
      page
        .locator(".pr-stack-list")
        .getByRole("img", {
          name: "Hunk progress unavailable for the current PR comparison",
          exact: true,
        })
        .first()
        .locator(".progress-fill"),
    ).toHaveAttribute("stroke-dashoffset", "100");
  });

  test("a known empty PR comparison has a completed ring", async ({ page, biff }) => {
    // Given a current comparison with no reviewable hunks
    await createPullRequests(biff, linear);
    await loadPullRequest(biff, 11);
    await page.goto("/pr/example/repo/22");

    // When its stack opens
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();

    // Then the known empty review is complete
    await expect(
      page
        .locator(".pr-stack-list")
        .getByRole("img", { name: "0 of 0 hunks reviewed", exact: true })
        .first()
        .locator(".progress-fill"),
    ).toHaveAttribute("stroke-dashoffset", "0");
  });

  test("stack ordinals remain in the first column", async ({ page, biff }) => {
    // Given the middle PR in a three-PR stack
    await createPullRequests(biff, linear);
    await page.goto("/pr/example/repo/22");

    // When the stack opens
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();

    // Then the original numbered circles lead each row
    await expect(page.locator(".pr-stack-row > a > :first-child.pr-stack-position")).toHaveText([
      "1",
      "2",
      "3",
    ]);
  });

  test("progress follows the PR details before the status columns", async ({ page, biff }) => {
    // Given a neighboring PR with reviewed hunks and approval
    await createPullRequests(biff, linear);
    await biff.fakes.reviews.create.mutate({
      alias: "example/repo/11",
      author: "other",
      state: "APPROVED",
    });
    await biff.fakes.pullRequests.update.mutate({
      alias: "example/repo/11",
      reviewDecision: "APPROVED",
      checks: "Failing",
    });

    await saveStatus(biff, 11);
    await page.goto("/pr/example/repo/22");

    // When the stack opens with status loaded
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();
    await page
      .locator(".pr-stack-list")
      .getByRole("img", { name: "Approved by @other", exact: true })
      .waitFor();

    // Then progress is the trailing link column directly before the status columns
    await expect(
      page.locator(
        ".pr-stack-row > a:has(> .pr-stack-details + .pr-stack-progress:last-child) + .pr-stack-status",
      ),
    ).toHaveCount(3);
  });

  test("keyboard focus outlines the whole stack row including status columns", async ({
    page,
    biff,
  }) => {
    // Given the middle PR in an open stack
    await createPullRequests(biff, linear);
    await page.goto("/pr/example/repo/22");
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();

    // When keyboard navigation selects the next PR
    await page.keyboard.press("ArrowDown");

    // Then the full row owns the focus outline rather than just its link
    await expect(page.locator(".pr-stack-row:has(> a:focus-visible)")).toHaveCSS(
      "outline-style",
      "solid",
    );
  });

  test("CI buttons keep their own keyboard focus outline", async ({ page, biff }) => {
    // Given failing CI on a neighboring PR
    await createPullRequests(biff, linear);
    await biff.fakes.pullRequests.update.mutate({ alias: "example/repo/11", checks: "Failing" });

    await saveStatus(biff, 11);
    await page.goto("/pr/example/repo/22");
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();
    await page.keyboard.press("ArrowUp");

    // When the CI action receives focus during keyboard navigation
    const failure = page
      .locator(".pr-stack-list")
      .getByRole("button", { name: "CI failing", exact: true });
    await failure.waitFor();
    await failure.focus();

    // Then the CI action retains a distinct focus indicator
    await expect(page.locator(".pr-stack-status button:focus-visible")).toHaveCSS(
      "outline-style",
      "solid",
    );
  });

  test("PR metadata shows its stack position next to the repository and number", async ({
    page,
    biff,
  }) => {
    // Given a PR in the middle of a stack
    await createPullRequests(biff, linear);
    // When its review opens
    await page.goto("/pr/example/repo/22");
    // Then the metadata beside the repository and number includes the stack counter
    await expect(
      page
        .locator(".review-metadata")
        .getByRole("button", { name: "Stack: PR 2 of 3", exact: true }),
    ).toBeVisible();
  });

  test("switching stacked PRs opens the selected PR's complete diff", async ({ page, biff }) => {
    // Given the second PR in a two-PR stack, which a push gave a second commit
    const files = changes(["reviews"]);
    await createPullRequests(biff, [
      { ...linear[0], files },
      { ...linear[1], files },
    ]);
    await biff.fakes.pushes.create.mutate({ alias: "example/repo/22", files });
    // And an individual commit selected within it
    await page.goto(`/pr/example/repo/22?commit=${linear[1].head}`);
    // When another PR is chosen from the stack
    await page.getByRole("button", { name: "Stack: PR 2 of 2", exact: true }).click();
    await page
      .locator(".pr-stack-popover")
      .getByRole("link")
      .filter({ hasText: "Add the storage layer" })
      .click();
    // Then navigation drops the previous PR's commit selection
    await expect(page).toHaveURL("/pr/example/repo/11/f/reviews.ts");
  });
});

/**
 * Load a PR as a reader's browser would, and wait until the server has classified its diff.
 *
 * Only a classified comparison has hunk progress.
 */
async function loadPullRequest(biff: Biff, number: number): Promise<void> {
  const pr = { repo: "example/repo", number };
  await biff.api.pr.openDiff.query({ pr });
  await expect
    .poll(async () => (await biff.api.review.reconciliation.query({ review: pr })).state)
    .toBe("ready");
}

/** Load a PR, then save approvals of its first `count` hunks, as the reader would by pressing Space. */
async function approveHunks(biff: Biff, number: number, count: number): Promise<void> {
  await loadPullRequest(biff, number);
  const github = await biff.fakes.pullRequests.read.query({ alias: `example/repo/${number}` });
  const files = parsePatchFiles(github.patch, undefined, true).flatMap((entry) => entry.files);
  for (const hunk of (await identifyHunks(files)).slice(0, count))
    await biff.api.review.saveApprovals.mutate({
      review: { repo: "example/repo", number },
      head: github.activity.head,
      changes: [
        {
          identity: {
            path: hunk.path,
            hash: hunk.hash,
            oldLine: hunk.oldLine,
            newLine: hunk.newLine,
            duplicate: hunk.duplicate,
          },
          reviewed: true,
        },
      ],
    });
}

/** A one-line change in a TypeScript file for each name, such as `a.ts`. */
function changes(names: string[]): Record<string, FileChange> {
  return Object.fromEntries(
    names.map((name) => [`${name}.ts`, { before: "old\n", after: `new ${name}\n` }]),
  );
}

/**
 * Have Biff read and save a PR's status from GitHub, as an inbox refresh does for PRs in a queue.
 *
 * The stack shows neighbors' saved statuses; it doesn't fetch them from GitHub itself.
 */
async function saveStatus(biff: Biff, number: number): Promise<void> {
  const pr = { repo: "example/repo", number };
  await biff.api.pr.status.query({ pr, refresh: true });
  await expect
    .poll(async () => (await biff.api.pr.status.query({ pr })).sync.refreshing)
    .toBe(false);
}

/** Open each PR on GitHub. */
async function createPullRequests(biff: Biff, pulls: PullRequestInput[]): Promise<void> {
  for (const pull of pulls) await biff.fakes.pullRequests.create.mutate(pull);
}

/** A PR in `example/repo` whose branch `head` is based on branch `base`, with an empty diff. */
function stackPull(number: number, title: string, base: string, head: string): PullRequestInput {
  return {
    alias: `example/repo/${number}`,
    title,
    author: "author",
    baseRef: base,
    headRef: head,
    head: String(number).padStart(40, "a"),
    files: {},
  };
}
