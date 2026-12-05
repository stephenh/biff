import { chromium, expect, test, type Browser, type Page } from "@playwright/test";
import { stackPosition, type StackPullRequest } from "../../../src/server/pullRequests/prStack";
import { cachedRead, fakeApi, prReviewFixture, type ApiHandlers } from "../fixtures/fakeApi";
import type { PullRequestStatus } from "../../../src/shared/types";

const pulls = [
  { number: 11, title: "Add the storage layer" },
  { number: 22, title: "Expose the review API" },
  { number: 33, title: "Build the review interface" },
];
const linearPulls = [
  stackPull(pulls[0], "main", "first"),
  stackPull(pulls[1], "first", "second"),
  stackPull(pulls[2], "second", "third"),
];
const forkedPulls = [
  ...linearPulls,
  stackPull({ number: 44, title: "Add a second interface" }, "second", "fourth"),
];

test.describe("PR stack navigation", () => {
  let browser: Browser;
  let page: Page;
  let forked: boolean;
  let api: ApiHandlers;
  let statuses: Map<number, PullRequestStatus>;
  const neutralStatus: PullRequestStatus = {
    head: "a".repeat(40),
    reviewDecision: "REVIEW_REQUIRED",
    checks: "Passing",
  };
  test.beforeAll(async () => {
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium",
    });
  });
  test.afterAll(async () => {
    await browser.close();
  });
  test.afterEach(async () => {
    await page.close();
  });
  test.beforeEach(async () => {
    forked = false;
    page = await browser.newPage({ baseURL: "http://127.0.0.1:5173" });
    await page.route("**/api/**", (route) => route.fulfill({ json: [] }));
    statuses = new Map();
    api = await fakeApi(page, {
      "pr.review": (input) =>
        prReviewFixture({
          pr: {
            ...(forked ? forkedPulls : linearPulls).find((pr) => pr.number === input.pr.number),
            user: { login: "me" },
            head: { sha: "a".repeat(40) },
            base: { sha: "b".repeat(40) },
          },
          patch: "",
        }),
      "pr.status": (input) => cachedRead(statuses.get(input.pr.number) ?? neutralStatus),
      "pr.stack": (input) => stackPosition(forked ? forkedPulls : linearPulls, input.pr.number),
    });
  });

  test("one click reveals every PR title", async () => {
    // Given the middle PR in a three-PR stack
    await page.goto("/pr/example/repo/22");

    // When the stack control is clicked once
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();

    // Then the entire stack is readable without opening a second control
    await expect(page.locator(".pr-stack-list .pr-stack-title")).toHaveText(
      pulls.map((pr) => pr.title),
    );
  });

  test("the current PR is identified and focused", async () => {
    // Given the middle PR
    await page.goto("/pr/example/repo/22");

    // When its stack is opened
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();

    // Then focus starts on the highlighted current PR
    await expect(page.locator('.pr-stack-list a[aria-current="page"]')).toBeFocused();
  });

  test("a PR in the list opens directly", async () => {
    // Given the stack list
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

  test("next navigates without opening the list", async () => {
    // Given the middle PR
    await page.goto("/pr/example/repo/22");

    // When the next arrow is clicked
    await page.getByRole("link", { name: "Next PR in stack", exact: true }).click();

    // Then the next PR is opened
    await expect(page).toHaveURL("/pr/example/repo/33");
  });

  test("previous navigates without opening the list", async () => {
    // Given the middle PR
    await page.goto("/pr/example/repo/22");

    // When the previous arrow is clicked
    await page.getByRole("link", { name: "Previous PR in stack", exact: true }).click();

    // Then the preceding PR is opened
    await expect(page).toHaveURL("/pr/example/repo/11");
  });

  test("the base PR has no previous action", async () => {
    // Given the base of the stack
    await page.goto("/pr/example/repo/11");

    // When its stack navigation loads
    await page.getByRole("navigation", { name: "PR stack", exact: true }).waitFor();

    // Then the previous arrow is disabled
    await expect(
      page.getByRole("button", { name: "Previous PR in stack", exact: true }),
    ).toBeDisabled();
  });

  test("the top PR has no next action", async () => {
    // Given the top of the stack
    await page.goto("/pr/example/repo/33");

    // When its stack navigation loads
    await page.getByRole("navigation", { name: "PR stack", exact: true }).waitFor();

    // Then the next arrow is disabled
    await expect(
      page.getByRole("button", { name: "Next PR in stack", exact: true }),
    ).toBeDisabled();
  });

  test("Escape returns focus to the stack control", async () => {
    // Given the open stack list
    await page.goto("/pr/example/repo/22");
    const trigger = page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true });
    await trigger.click();
    await expect(page.locator('.pr-stack-list a[aria-current="page"]')).toBeFocused();

    // When the list is dismissed
    await page.keyboard.press("Escape");

    // Then keyboard navigation resumes at its trigger
    await expect(trigger).toBeFocused();
  });

  test("arrow keys and Enter open a neighboring PR", async () => {
    // Given keyboard focus on the current PR in the list
    await page.goto("/pr/example/repo/22");
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();
    await expect(page.locator('.pr-stack-list a[aria-current="page"]')).toBeFocused();

    // When the reader moves down and activates the next link
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");

    // Then the next PR opens
    await expect(page).toHaveURL("/pr/example/repo/33");
  });

  test("an outside click dismisses the list", async () => {
    // Given an open stack list
    await page.goto("/pr/example/repo/22");
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();

    // When the reader clicks outside
    await page.locator(".source-toolbar").click({ position: { x: 5, y: 5 } });

    // Then the popover is dismissed
    await expect(page.getByRole("dialog", { name: "PR stack · 3 PRs", exact: true })).toBeHidden();
  });

  test("the stack list fits a narrow viewport", async () => {
    // Given a PR viewed on a narrow screen
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/pr/example/repo/22");

    // When the stack list opens beside its trigger
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();

    // Then the complete chooser remains inside the viewport
    await expect(
      page.getByRole("dialog", { name: "PR stack · 3 PRs", exact: true }),
    ).toBeInViewport({ ratio: 1 });
  });

  test("a pre-fork file deep link shows only the shared linear chain", async () => {
    // Given a stack that splits above the current PR
    forked = true;
    await page.goto("/pr/example/repo/11/f/graphql-codegen-joist.mjs");

    // When its stack selector is opened
    await page.getByRole("button", { name: "Stack: PR 1 of 2", exact: true }).click();

    // Then child stacks are not shown in the pre-fork PR
    await expect(page.locator(".pr-stack-list .pr-stack-title")).toHaveText([
      "Add the storage layer",
      "Expose the review API",
    ]);
  });

  test("the shared chain ends where child stacks split", async () => {
    // Given the PR where the stack splits
    forked = true;
    await page.goto("/pr/example/repo/22");

    // When its stack navigation loads
    await page.getByRole("button", { name: "Stack: PR 2 of 2", exact: true }).waitFor();

    // Then neither child stack is offered as the next PR
    await expect(
      page.getByRole("button", { name: "Next PR in stack", exact: true }),
    ).toBeDisabled();
  });

  test("previous from a branch tip opens its parent, not a sibling", async () => {
    // Given the second tip of a branching stack
    forked = true;
    await page.goto("/pr/example/repo/44");

    // When the previous arrow is clicked
    await page.getByRole("link", { name: "Previous PR in stack", exact: true }).click();

    // Then navigation follows the dependency instead of a sibling stack
    await expect(page).toHaveURL("/pr/example/repo/22");
  });

  test("a branch tip does not offer its sibling as the next PR", async () => {
    // Given the first tip of a branching stack
    forked = true;
    await page.goto("/pr/example/repo/33");

    // When its stack navigation loads
    await page.getByRole("navigation", { name: "PR stack", exact: true }).waitFor();

    // Then a sibling is not presented as a descendant
    await expect(
      page.getByRole("button", { name: "Next PR in stack", exact: true }),
    ).toBeDisabled();
  });

  test("an unambiguous next PR remains one click away in a branching stack", async () => {
    // Given a PR below the fork
    forked = true;
    await page.goto("/pr/example/repo/11");

    // When its next arrow is clicked
    await page.getByRole("link", { name: "Next PR in stack", exact: true }).click();

    // Then the unique child opens directly
    await expect(page).toHaveURL("/pr/example/repo/22");
  });

  test("a child stack includes shared ancestors but not its sibling", async () => {
    // Given the second child stack after a split
    forked = true;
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

  test("child stack rows remain flat", async () => {
    // Given a PR after a split
    forked = true;
    await page.goto("/pr/example/repo/44");

    // When its stack is opened
    await page.getByRole("button", { name: "Stack: PR 3 of 3", exact: true }).click();

    // Then the child has the same standard row padding as a linear stack
    await expect(page.locator('.pr-stack-list a[aria-current="page"]')).toHaveCSS(
      "padding-inline-start",
      "10px",
    );
  });

  test("another reviewer's approval uses the title's blue check", async () => {
    // Given another reviewer approved a neighboring PR
    statuses.set(11, {
      head: "a".repeat(40),
      reviewDecision: "REVIEW_REQUIRED",
      approvers: ["other"],
      checks: "Passing",
    });
    await page.goto("/pr/example/repo/22");

    // When the stack is opened
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();

    // Then its approval has the same actor and color as PR titles
    await expect(
      page.locator(".pr-stack-list").getByRole("img", { name: "Approved by @other", exact: true }),
    ).toHaveCSS("color", "rgb(130, 180, 255)");
  });

  test("the current PR reuses my title approval", async () => {
    // Given my approval on the current PR
    statuses.set(22, {
      head: "a".repeat(40),
      reviewDecision: "APPROVED",
      approvers: ["me"],
      viewerHasApproved: true,
      checks: "Passing",
    });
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

  test("neighbor status requests wait until the stack opens", async () => {
    // Given a closed stack and observable neighbor status requests
    const requests: number[] = [];
    api["pr.status"] = (input) => {
      requests.push(input.pr.number);
      return cachedRead(neutralStatus);
    };

    // When the PR and its title status have loaded without opening the stack
    const loaded = page.waitForResponse((response) =>
      response.url().includes("/api/trpc/pr.status"),
    );
    await page.goto("/pr/example/repo/22");
    await loaded;
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).waitFor();

    // Then only the current title requested status
    expect(requests).toEqual([22]);
  });

  test("failed checks are actionable without navigating away from the current PR", async () => {
    // Given failing CI on a neighboring PR
    statuses.set(11, {
      head: "a".repeat(40),
      reviewDecision: "REVIEW_REQUIRED",
      checks: "Failing",
    });
    api["pr.failedChecks"] = (input) =>
      input.pr.number === 11 ? [{ name: "Tests", url: "https://ci.example/tests" }] : [];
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

  test("stored hunk progress appears in the right-hand column", async () => {
    // Given cached hunk counts for one PR and no comparison for its neighbors
    api["pr.stack"] = () => ({
      position: 2,
      total: 3,
      pulls: pulls.map((pr) =>
        pr.number === 11 ? { ...pr, progress: { reviewed: 3, total: 7 } } : pr,
      ),
    });
    await page.goto("/pr/example/repo/22");

    // When its stack opens
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();

    // Then known progress is shown without inventing counts for unvisited PRs
    await expect(page.locator(".pr-stack-progress > span")).toHaveText(["3/7", "—", "—"]);
  });

  test("pending re-review takes precedence over the old approval in the stack", async () => {
    // Given a neighboring PR requested another review after my approval
    statuses.set(11, {
      head: "a".repeat(40),
      reviewDecision: "APPROVED",
      approvers: ["me"],
      viewerHasApproved: true,
      viewerReReviewRequested: true,
      checks: "Passing",
    });
    await page.goto("/pr/example/repo/22");

    // When its stack opens
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();

    // Then the existing redo indicator replaces the completed approval
    await expect(
      page.locator(".pr-stack-list").getByRole("img", { name: "Re-review requested", exact: true }),
    ).toHaveText("↻");
  });

  test("approval checks stay aligned whether CI is failing or passing", async () => {
    // Given approvals on two PRs, only one of which has failing CI
    statuses.set(11, {
      head: "a".repeat(40),
      reviewDecision: "APPROVED",
      approvers: ["other"],
      checks: "Passing",
    });
    statuses.set(22, {
      head: "a".repeat(40),
      reviewDecision: "APPROVED",
      approvers: ["me"],
      viewerHasApproved: true,
      checks: "Failing",
    });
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

  test("CI crosses stay aligned whether a PR has an approval or not", async () => {
    // Given two failing PRs, only one of which has an approval
    statuses.set(11, {
      head: "a".repeat(40),
      reviewDecision: "APPROVED",
      approvers: ["other"],
      checks: "Failing",
    });
    statuses.set(22, {
      head: "a".repeat(40),
      reviewDecision: "REVIEW_REQUIRED",
      checks: "Failing",
    });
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

  test("loading status does not change the space available for a PR title", async () => {
    // Given a neighboring PR whose status request is held
    const release = Promise.withResolvers<void>();
    api["pr.status"] = async (input) => {
      if (input.pr.number !== 11) return cachedRead(neutralStatus);
      await release.promise;
      return cachedRead({
        head: "a".repeat(40),
        reviewDecision: "APPROVED",
        approvers: ["other"],
        checks: "Failing",
      });
    };
    await page.goto("/pr/example/repo/22");
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();
    const link = page.locator(".pr-stack-row > a").first();
    await page.locator(".pr-stack-status").first().waitFor({ state: "attached" });
    const before = await link.boundingBox();

    // When the approval and CI failure arrive
    release.resolve();
    await page
      .locator(".pr-stack-list")
      .getByRole("button", { name: "CI failing", exact: true })
      .waitFor();
    const after = await link.boundingBox();

    // Then both columns were already reserved before loading finished
    expect(after!.width).toBeCloseTo(before!.width, 1);
  });

  test("j continues stack navigation from the help button", async () => {
    // Given the middle PR is selected and focus moved to stack help
    await page.goto("/pr/example/repo/22");
    await page.getByRole("button", { name: "Stack: PR 2 of 3", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "PR stack · 3 PRs", exact: true });
    await dialog.getByRole("button", { name: "Keyboard shortcuts", exact: true }).click();

    // When the reader navigates without first returning focus to a PR link
    await page.keyboard.press("j");

    // Then selection advances from the current PR
    await expect(page.locator(".pr-stack-row > a").nth(2)).toBeFocused();
  });

  test("the stack ring shows the PR's overall hunk completion", async () => {
    // Given cached overall progress for a neighboring PR
    api["pr.stack"] = () => ({
      position: 2,
      total: 3,
      pulls: pulls.map((pr) => ({ ...pr, progress: { reviewed: 1, total: 4 } })),
    });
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

  test("unknown PR progress does not appear completed", async () => {
    // Given a stack without cached comparisons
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

  test("a known empty PR comparison has a completed ring", async () => {
    // Given a current comparison with no reviewable hunks
    api["pr.stack"] = () => ({
      position: 2,
      total: 3,
      pulls: pulls.map((pr) => ({ ...pr, progress: { reviewed: 0, total: 0 } })),
    });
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

  test("stack ordinals remain in the first column", async () => {
    // Given the middle PR in a three-PR stack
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

  test("progress follows the PR details before the status columns", async () => {
    // Given a neighboring PR with reviewed hunks and approval
    api["pr.stack"] = () => ({
      position: 2,
      total: 3,
      pulls: pulls.map((pr) => ({ ...pr, progress: { reviewed: 3, total: 7 } })),
    });
    statuses.set(11, {
      head: "a".repeat(40),
      reviewDecision: "APPROVED",
      approvers: ["other"],
      checks: "Failing",
    });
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

  test("keyboard focus outlines the whole stack row including status columns", async () => {
    // Given the middle PR in an open stack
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

  test("CI buttons keep their own keyboard focus outline", async () => {
    // Given failing CI on a neighboring PR
    statuses.set(11, {
      head: "a".repeat(40),
      reviewDecision: "REVIEW_REQUIRED",
      checks: "Failing",
    });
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
});

/** Model base/head links so forked-stack browser tests use the actual inference rules. */
function stackPull(
  pr: { number: number; title: string },
  base: string,
  head: string,
): StackPullRequest {
  return {
    ...pr,
    base: { ref: base, repo: { full_name: "example/repo" } },
    head: { ref: head, repo: { full_name: "example/repo" } },
  };
}
