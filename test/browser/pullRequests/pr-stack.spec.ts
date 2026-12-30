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
  test("one click reveals every PR's number and title", async ({ page, biff }) => {
    // Given the middle PR in a three-PR stack
    await createPullRequests(biff, linear);
    await page.goto("/pr/example/repo/22");

    // When the reader clicks the stack button once
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();

    // Then the list shows every PR's number and title
    await expect(page.locator(".pr-stack-list .pr-stack-title")).toHaveText([
      "#11 Add the storage layer",
      "#22 Expose the review API",
      "#33 Build the review interface",
    ]);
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

  test("Escape returns focus to the stack button", async ({ page, biff }) => {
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
      "#11 Add the storage layer",
      "#22 Expose the review API",
    ]);
  });

  test("the stack list ends at the PR where the stack splits", async ({ page, biff }) => {
    // Given the PR where the stack splits
    await createPullRequests(biff, forked);
    await page.goto("/pr/example/repo/22");

    // When its stack is opened
    await page.getByRole("button", { name: "Stack: PR 2 of 2", exact: true }).click();

    // Then the list has neither child stack
    await expect(page.locator(".pr-stack-list .pr-stack-title")).toHaveText([
      "#11 Add the storage layer",
      "#22 Expose the review API",
    ]);
  });

  test("a child stack includes shared ancestors but not its sibling", async ({ page, biff }) => {
    // Given the second child stack after a split
    await createPullRequests(biff, forked);
    await page.goto("/pr/example/repo/44");

    // When its linear stack is opened
    await page.getByRole("button", { name: "Stack: PR 3 of 3", exact: true }).click();

    // Then the path includes only this child and the shared ancestors
    await expect(page.locator(".pr-stack-list .pr-stack-title")).toHaveText([
      "#11 Add the storage layer",
      "#22 Expose the review API",
      "#44 Add a second interface",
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

  test("the stack list shows a hunk count only for PRs with saved progress", async ({
    page,
    biff,
  }) => {
    // Given a stack whose first PR has seven hunks, three of them reviewed
    await createPullRequests(biff, [
      { ...linear[0], files: changes(["a", "b", "c", "d", "e", "f", "g"]) },
      ...linear.slice(1),
    ]);
    await approveHunks(biff, 11, 3);
    // And the reader has never opened the third PR, so Biff has no saved progress for it
    await page.goto("/pr/example/repo/22");

    // When its stack opens
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();

    // Then the first PR shows its count, and the unopened third PR shows a dash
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

  test("each row starts with the PR's progress ring", async ({ page, biff }) => {
    // Given the middle PR in a three-PR stack
    await createPullRequests(biff, linear);
    await page.goto("/pr/example/repo/22");

    // When the stack opens
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();

    // Then the ring comes before the title in every row
    await expect(
      page.locator(".pr-stack-row > a > .pr-stack-progress:first-child + .pr-stack-title"),
    ).toHaveCount(3);
  });

  test("the hunk count sits below the progress ring", async ({ page, biff }) => {
    // Given a neighboring PR with one hunk
    await createPullRequests(biff, [{ ...linear[0], files: changes(["a"]) }, ...linear.slice(1)]);
    // And the reader opened that PR earlier, so Biff has saved its hunk count
    await loadPullRequest(biff, 11);
    await page.goto("/pr/example/repo/22");

    // When the stack opens
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();
    const progress = page.locator(".pr-stack-progress").first();
    const ring = (await progress.getByRole("img").boundingBox())!;
    const count = (await progress.getByText("0/1", { exact: true }).boundingBox())!;

    // Then the count is below the ring
    expect(count.y).toBeGreaterThanOrEqual(ring.y + ring.height);
    // And the count is centered under the ring
    expect(count.x + count.width / 2).toBeCloseTo(ring.x + ring.width / 2, 0);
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

  test("the open stack list counts an agent's new private reply as unread", async ({
    page,
    biff,
  }) => {
    // Given a private thread on a neighboring PR
    await createPullRequests(biff, [{ ...linear[0], files: changes(["a"]) }, ...linear.slice(1)]);
    const thread = await startThread(biff, 11, "a.ts");
    // And the reader has the stack open on another PR
    await page.goto("/pr/example/repo/22");
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();
    const unread = page
      .locator(".pr-stack-row")
      .first()
      .getByRole("img", { name: /unread/ });
    await expect(page.locator(".pr-stack-row")).toHaveCount(3);
    await expect(unread).toHaveCount(0);

    // When an agent replies to the thread
    await replyAsAgent(biff, 11, thread);

    // Then that PR's row shows one unread thread
    await expect(unread).toHaveAccessibleName("1 unread thread");
  });

  test("the open stack list shows a neighbor's status once GitHub answers", async ({
    page,
    biff,
  }) => {
    // Given a neighboring PR with failing CI and no saved status
    await createPullRequests(biff, linear);
    await biff.fakes.pullRequests.update.mutate({ alias: "example/repo/11", checks: "Failing" });
    await page.goto("/pr/example/repo/22");

    // When the reader opens the stack, which starts a refresh of that PR from GitHub
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();

    // Then the failure appears without reopening the list
    await expect(
      page.locator(".pr-stack-row").first().getByRole("button", { name: "CI failing" }),
    ).toBeVisible();
  });

  test("opening the stack list counts a teammate's new GitHub reply as unread", async ({
    page,
    biff,
  }) => {
    // Given the reader commented on a neighboring PR
    await createPullRequests(biff, [{ ...linear[0], files: changes(["a"]) }, ...linear.slice(1)]);
    const comment = { alias: "example/repo/11", path: "a.ts", line: 1 };
    const root = await biff.fakes.comments.create.mutate({
      ...comment,
      author: "reviewer",
      body: "Rename this",
    });
    // And a teammate replied on GitHub
    await biff.fakes.comments.create.mutate({
      ...comment,
      author: "teammate",
      body: "Done",
      inReplyTo: root.id,
    });
    await page.goto("/pr/example/repo/22");

    // When the reader opens the stack, which starts a refresh of that PR from GitHub
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();

    // Then that PR's row shows one unread thread
    await expect(
      page
        .locator(".pr-stack-row")
        .first()
        .getByRole("img", { name: /unread/ }),
    ).toHaveAccessibleName("1 unread thread");
  });

  test("unread badges line up when one PR also shows New changes", async ({ page, biff }) => {
    // Given PR 11 has new code since the reader approved it
    await createPullRequests(biff, [{ ...linear[0], files: changes(["a"]) }, ...linear.slice(1)]);
    await biff.fakes.reviews.create.mutate({
      alias: "example/repo/11",
      author: "reviewer",
      state: "APPROVED",
    });
    await saveStatus(biff, 11);
    await loadPullRequest(biff, 11);
    await biff.fakes.pushes.create.mutate({
      alias: "example/repo/11",
      files: changes(["a", "b"]),
    });
    await loadPullRequest(biff, 11);
    // And a teammate answered the reader in one thread of PR 11, and in ten threads of PR 33
    for (const number of [11, ...Array<number>(10).fill(33)]) {
      const comment = { alias: `example/repo/${number}`, path: "a.ts", line: 1 };
      const root = await biff.fakes.comments.create.mutate({
        ...comment,
        author: "reviewer",
        body: "Rename this",
      });
      await biff.fakes.comments.create.mutate({
        ...comment,
        author: "teammate",
        body: "Done",
        inReplyTo: root.id,
      });
    }
    await saveStatus(biff, 11);
    await saveStatus(biff, 33);

    // When the reader opens the stack
    await page.goto("/pr/example/repo/22");
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();
    const list = page.locator(".pr-stack-list");
    await list.getByText("New changes", { exact: true }).waitFor();
    const first = await list
      .getByRole("img", { name: "1 unread thread", exact: true })
      .boundingBox();
    const last = await list.getByRole("img", { name: "10 unread threads" }).boundingBox();

    // Then both badges start at the same place
    expect(first!.x).toBeCloseTo(last!.x, 1);
  });

  test("the stack list shows current hunk progress each time it opens", async ({ page, biff }) => {
    // Given the reader has a PR open, and its neighbor has two unreviewed hunks
    await createPullRequests(biff, [
      { ...linear[0], files: changes(["a", "b"]) },
      ...linear.slice(1),
    ]);
    await loadPullRequest(biff, 11);
    await page.goto("/pr/example/repo/22");
    // And the reader opened the list, which showed no reviewed hunks, then closed it
    const trigger = page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true });
    await trigger.click();
    const count = page.locator(".pr-stack-progress > span").first();
    await expect(count).toHaveText("0/2");
    await page.keyboard.press("Escape");

    // When the reader reviews a hunk in another tab, then opens the list again
    await approveHunks(biff, 11, 1);
    await trigger.click();

    // Then the list counts that hunk
    await expect(count).toHaveText("1/2");
  });

  test("the stack list includes a PR that joined the stack after the page loaded", async ({
    page,
    biff,
  }) => {
    // Given the reader has the top PR of a two-PR stack open
    await createPullRequests(biff, linear.slice(0, 2));
    await page.goto("/pr/example/repo/22");
    const trigger = page.getByRole("button", { name: "Stack: PR 2 of 2", exact: true });
    await trigger.waitFor();
    // And someone then stacks a third PR on it
    await createPullRequests(biff, linear.slice(2));

    // When Biff refreshes the stack, and the reader opens the list
    await refreshStack(biff, 22);
    await trigger.click();

    // Then the list has the third PR
    await expect(page.locator(".pr-stack-list .pr-stack-title")).toHaveText([
      "#11 Add the storage layer",
      "#22 Expose the review API",
      "#33 Build the review interface",
    ]);
  });

  test("the stack list still links to the next PR after the current PR merges", async ({
    page,
    biff,
  }) => {
    // Given the reader has the bottom PR open
    await createPullRequests(biff, linear);
    await page.goto("/pr/example/repo/11");
    const trigger = page.getByRole("button", { name: "Stack: PR 1 of 3", exact: true });
    await trigger.waitFor();
    // And the PR then merges, so GitHub no longer returns it as an open PR
    await biff.fakes.pullRequests.update.mutate({ alias: "example/repo/11", state: "MERGED" });

    // When Biff refreshes the stack, the page reads it again, and the reader opens the list
    await refreshStack(biff, 11);
    await page.waitForResponse((response) => response.url().includes("/api/trpc/pr.stack?"));
    await trigger.click();

    // Then the next PR is still one click away
    await page.getByRole("link").filter({ hasText: "Expose the review API" }).click();
    await expect(page).toHaveURL("/pr/example/repo/22");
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

/** As the reader, start a private thread on line 1 of a PR's `file`, and return its ID. */
async function startThread(biff: Biff, number: number, file: string): Promise<string> {
  // Biff rejects comments on unknown commits. Opening the PR records its commits.
  await loadPullRequest(biff, number);
  const github = await biff.fakes.pullRequests.read.query({ alias: `example/repo/${number}` });
  const discussion = await biff.api.review.createThread.mutate({
    review: { repo: "example/repo", number },
    path: file,
    line: 1,
    side: "RIGHT",
    commitId: github.activity.head,
    baseCommitId: github.base,
    body: "Rename this",
    submissionId: crypto.randomUUID(),
  });
  return discussion.threads[0]!.id;
}

/** Attach an agent to a PR, and reply privately to one of its threads. */
async function replyAsAgent(biff: Biff, number: number, threadId: string): Promise<void> {
  // An agent attaches from a working copy that has the PR's branch.
  const github = await biff.fakes.pullRequests.read.query({ alias: `example/repo/${number}` });
  await biff.fakes.workingCopies.create.mutate({
    id: "fixture",
    bookmark: github.headRef,
    files: changes(["a"]),
  });
  const session = await biff.fakes.agentSessions.create.mutate({
    workingCopy: "fixture",
    pr: { repo: "example/repo", number },
    agentSession: "opencode:ses_author",
  });
  await biff.api.agentSessions.reply.mutate({
    id: session.id,
    threadId,
    body: "Fixed.",
    submissionId: crypto.randomUUID(),
  });
}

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
 * The stack list then shows the status as soon as it opens, without waiting for GitHub.
 */
async function saveStatus(biff: Biff, number: number): Promise<void> {
  const pr = { repo: "example/repo", number };
  await biff.api.pr.status.query({ pr, refresh: true });
  await expect
    .poll(async () => (await biff.api.pr.status.query({ pr })).sync.refreshing)
    .toBe(false);
}

/** Have Biff read the repository's open PRs from GitHub now, rather than after two minutes. */
async function refreshStack(biff: Biff, number: number): Promise<void> {
  const pr = { repo: "example/repo", number };
  await biff.api.pr.stack.query({ pr, refresh: true });
  await expect
    .poll(async () => (await biff.api.pr.stack.query({ pr })).sync.refreshing)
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
