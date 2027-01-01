import { expect, test } from "../../support/server";
import {
  earlier,
  alias,
  openMyPullRequest,
  openTheirPullRequest,
  requestMyReview,
  review,
  syncInbox,
  track,
} from "../../support/inbox";

test.describe("Personal PR inbox", () => {
  test("my approval uses a full-green check in the list", async ({ page, biff }) => {
    // Given my approval and another reviewer's approval while required reviews remain pending
    await openTheirPullRequest(biff, 1, "First PR");
    await review(biff, 1, { author: "reviewer", state: "APPROVED" });
    await review(biff, 1, { author: "other", state: "APPROVED" });
    await track(biff, 1);
    await syncInbox(biff);

    // When the PR list opens
    await page.goto("/needs-review?filter=all");

    // Then my completed review uses the same full green as the PR header
    await expect(
      page
        .locator('[data-pr-id="example/repo/1"]')
        .getByRole("img", { name: "You approved this PR", exact: true }),
    ).toHaveCSS("color", "rgb(54, 208, 120)");
  });

  test("another reviewer's approval uses a blue check in the list", async ({ page, biff }) => {
    // Given another reviewer approved, but I have not
    await openMyPullRequest(biff, 1, "First PR");
    await review(biff, 1, { author: "other", state: "APPROVED" });
    await syncInbox(biff);

    // When the PR list opens
    await page.goto("/prs");

    // Then their approval uses the same blue as the PR header
    await expect(
      page
        .locator('[data-pr-id="example/repo/1"]')
        .getByRole("img", { name: "Approved by @other", exact: true }),
    ).toHaveCSS("color", "rgb(130, 180, 255)");
  });

  test("a list-row CI cross opens that PR's failed build links", async ({ page, biff }) => {
    // Given the first PR has a failing check
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await biff.fakes.checks.create.mutate({
      alias: alias(1),
      name: "CircleCI / tests",
      url: "https://ci.example/first-pr-tests",
    });
    await syncInbox(biff);
    await page.goto("/prs");

    // When its failure indicator is clicked
    await page
      .locator('[data-pr-id="example/repo/1"]')
      .getByRole("button", { name: "CI failing", exact: true })
      .click();

    // Then the correct PR's failed job can be opened directly
    await expect(page.getByRole("link", { name: "CircleCI / tests", exact: true })).toHaveAttribute(
      "href",
      "https://ci.example/first-pr-tests",
    );
  });

  test("pending re-reviews use an amber redo indicator in the list", async ({ page, biff }) => {
    // Given a fresh review request after my approval
    await requestMyReview(biff, 1, "First PR");
    await review(biff, 1, { author: "reviewer", state: "APPROVED", submittedAt: earlier });
    await syncInbox(biff);

    // When the inbox opens
    await page.goto("/needs-review");

    // Then the pending request uses amber instead of the completed-review green
    await expect(
      page
        .locator('[data-pr-id="example/repo/1"]')
        .getByRole("img", { name: "Re-review requested", exact: true }),
    ).toHaveCSS("color", "rgb(240, 199, 122)");
  });

  test("the list labels a re-review request even when the overall PR decision is approved", async ({
    page,
    biff,
  }) => {
    // Given all approvals are satisfied but the author has asked me to look again
    await requestMyReview(biff, 1, "First PR");
    await review(biff, 1, { author: "reviewer", state: "APPROVED", submittedAt: earlier });
    await biff.fakes.pullRequests.update.mutate({ alias: alias(1), reviewDecision: "APPROVED" });
    await syncInbox(biff);

    // When the inbox opens
    await page.goto("/needs-review");

    // Then the status text leads with the current request rather than the older approval
    await expect(
      page.locator('[data-pr-id="example/repo/1"] .inbox-badges > span').first(),
    ).toHaveText("Re-review requested · Approved by @reviewer");
  });

  test("the inbox overview shares the PR's saved re-review status", async ({ page, biff }) => {
    // Given a saved re-review, and metadata that can load without opening the diff
    await requestMyReview(biff, 1, "First PR");
    await review(biff, 1, { author: "reviewer", state: "APPROVED", submittedAt: earlier });
    await syncInbox(biff);
    await page.goto("/needs-review");

    // When opening the PR overview from its inbox row
    await page.getByLabel("Actions for PR 1", { exact: true }).click();
    await page.getByRole("button", { name: "PR overview", exact: true }).click();

    // Then it uses the same pending re-review message as the full PR page
    await expect(page.getByRole("dialog").locator(".pr-rereview-notice")).toHaveText(
      "↻ Re-review requested · you previously approved",
    );
  });

  test("approval tooltips in the list name the reviewer and my requested changes", async ({
    page,
    biff,
  }) => {
    // Given another person's approval and my current requested changes
    await openTheirPullRequest(biff, 1, "First PR");
    await review(biff, 1, { author: "haislip", state: "APPROVED" });
    await review(biff, 1, { author: "reviewer", state: "CHANGES_REQUESTED", body: "Please fix" });
    await biff.fakes.pullRequests.update.mutate({
      alias: alias(1),
      reviewDecision: "CHANGES_REQUESTED",
    });
    await track(biff, 1);
    await syncInbox(biff);

    // When opening the PR inbox
    await page.goto("/needs-review?filter=all");

    // Then the list gives the same specific explanation as the PR header
    await expect(
      page
        .locator('[data-pr-id="example/repo/1"]')
        .getByRole("img", { name: "Approved by @haislip", exact: true }),
    ).toHaveAttribute("title", "Approved by @haislip · You requested changes");
  });

  test("the PR list names approvers without annotating the reader's username", async ({
    page,
    biff,
  }) => {
    // Given someone else's approved PR, with approvals from another reviewer and the reader
    await openTheirPullRequest(biff, 1, "First PR");
    await review(biff, 1, { author: "alice", state: "APPROVED" });
    await review(biff, 1, { author: "reviewer", state: "APPROVED" });
    await biff.fakes.pullRequests.update.mutate({ alias: alias(1), reviewDecision: "APPROVED" });
    await track(biff, 1);
    await syncInbox(biff);

    // When opening the PR list
    await page.goto("/needs-review?filter=all");

    // Then the badge lists both usernames without a redundant personal marker
    await expect(
      page.locator(".inbox-badges").getByText("Approved by @alice, @reviewer", { exact: true }),
    ).toBeVisible();
  });

  test("another reviewer's approval is not presented as the reader's own", async ({
    page,
    biff,
  }) => {
    // Given a PR approved only by someone else
    await openMyPullRequest(biff, 1, "First PR");
    await review(biff, 1, { author: "alice", state: "APPROVED" });
    await biff.fakes.pullRequests.update.mutate({ alias: alias(1), reviewDecision: "APPROVED" });
    await syncInbox(biff);

    // When opening the PR list
    await page.goto("/prs");

    // Then the approval names that reviewer without a personal approval marker
    await expect(
      page.locator(".inbox-badges").getByText("Approved by @alice", { exact: true }),
    ).toBeVisible();
  });

  test("personal approval remains visible while the PR awaits other required reviews", async ({
    page,
    biff,
  }) => {
    // Given the reader has approved but GitHub still requires another review
    await openTheirPullRequest(biff, 1, "First PR");
    await review(biff, 1, { author: "reviewer", state: "APPROVED" });
    await biff.fakes.pullRequests.update.mutate({
      alias: alias(1),
      reviewDecision: "REVIEW_REQUIRED",
    });
    await track(biff, 1);
    await syncInbox(biff);

    // When opening the PR list
    await page.goto("/needs-review?filter=all");

    // Then the pending overall decision does not hide the reader's approval
    await expect(
      page
        .locator(".inbox-badges")
        .getByText("Awaiting review · Approved by @reviewer", { exact: true }),
    ).toBeVisible();
  });

  test("an approval Biff hasn't imported yet still renders without an approver name", async ({
    page,
    biff,
  }) => {
    // Given GitHub reports the PR approved, but its approving review isn't in the conversation
    await openMyPullRequest(biff, 1, "First PR");
    await biff.fakes.pullRequests.update.mutate({ alias: alias(1), reviewDecision: "APPROVED" });
    await syncInbox(biff);

    // When opening the PR list
    await page.goto("/prs");

    // Then the approval status shows without inventing an approver
    await expect(
      page.locator(".inbox-badges").getByText("Approved", { exact: true }),
    ).toBeVisible();
  });

  test("approved PRs have a green check beside their title", async ({ page, biff }) => {
    // Given a PR whose overall review decision is approved
    await openMyPullRequest(biff, 1, "First PR");
    await review(biff, 1, { author: "alice", state: "APPROVED" });
    await biff.fakes.pullRequests.update.mutate({ alias: alias(1), reviewDecision: "APPROVED" });
    await syncInbox(biff);

    // When opening the PR list
    await page.goto("/prs");

    // Then another reviewer's check uses blue rather than the reader's full-green approval
    await expect(page.locator(".pr-summary .card-title + .pr-approved-check")).toHaveCSS(
      "color",
      "rgb(130, 180, 255)",
    );
  });

  test("partial approval does not show an overall approval check", async ({ page, biff }) => {
    // Given the reader's approval while GitHub still requires other reviews
    await openTheirPullRequest(biff, 1, "First PR");
    await review(biff, 1, { author: "reviewer", state: "APPROVED" });
    await biff.fakes.pullRequests.update.mutate({
      alias: alias(1),
      reviewDecision: "REVIEW_REQUIRED",
    });
    await track(biff, 1);
    await syncInbox(biff);
    await page.goto("/needs-review?filter=all");

    // When the pending decision and individual approver are displayed
    await page.getByText("Awaiting review · Approved by @reviewer", { exact: true }).waitFor();

    // Then the PR does not claim to be fully approved
    await expect(
      page.locator(".pr-card").getByRole("img", { name: "Approved", exact: true }),
    ).toHaveCount(0);
  });

  test("failing CI has a small coral-red cross after the PR title and approval check", async ({
    page,
    biff,
  }) => {
    // Given an approved PR whose CI checks are failing
    await openMyPullRequest(biff, 1, "First PR");
    await review(biff, 1, { author: "alice", state: "APPROVED" });
    await biff.fakes.pullRequests.update.mutate({
      alias: alias(1),
      reviewDecision: "APPROVED",
      checks: "Failing",
    });
    await syncInbox(biff);

    // When opening the PR list
    await page.goto("/prs");

    // Then both indicators follow the title, with CI using the same coral red as deleted files
    await expect(page.locator(".card-title + .pr-approved-check + .pr-ci-failing")).toHaveCSS(
      "color",
      "rgb(241, 153, 168)",
    );
  });

  test("the failing CI icon replaces the old error-styled status label", async ({ page, biff }) => {
    // Given a PR with failing CI
    await openMyPullRequest(biff, 1, "First PR");
    await biff.fakes.pullRequests.update.mutate({
      alias: alias(1),
      reviewDecision: "REVIEW_REQUIRED",
      checks: "Failing",
    });
    await syncInbox(biff);
    await page.goto("/prs");

    // When its compact failure icon is displayed beside the title
    await page.getByRole("button", { name: "CI failing", exact: true }).waitFor();

    // Then the old, prominent failure label is no longer rendered
    await expect(page.getByText("CI: Failing", { exact: true })).toHaveCount(0);
  });

  test("PR status icons explain approvals and CI failures in hover tooltips", async ({
    page,
    biff,
  }) => {
    // Given an approved PR with failing CI
    await openMyPullRequest(biff, 1, "First PR");
    await review(biff, 1, { author: "alice", state: "APPROVED" });
    await biff.fakes.pullRequests.update.mutate({
      alias: alias(1),
      reviewDecision: "APPROVED",
      checks: "Failing",
    });
    await syncInbox(biff);
    await page.goto("/prs");
    await page.getByRole("button", { name: "CI failing", exact: true }).waitFor();

    // When reading the title-row icons' hover descriptions
    const tooltips = await page
      .locator(".pr-summary > div > .pr-approved-check, .pr-summary > div > .pr-ci-failing")
      .evaluateAll((icons) => icons.map((icon) => icon.getAttribute("title")));

    // Then approval names its reviewers and the cross explains the CI failure
    expect(tooltips).toEqual(["Approved by @alice", "Show failed CI checks"]);
  });
});
