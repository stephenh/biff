import type { FileChange } from "../../fakes/FakeWorkingCopyProvider";
import type { ReviewInput } from "../../support/testRouter";
import { activity } from "../fixtures/activity";
import { failRequests, holdRequests } from "../support/requests";
import { expect, test, type Biff } from "../support/server";

test.describe("PR header status", () => {
  test("my approval appears beside the title while other required reviews are pending", async ({
    page,
    biff,
  }) => {
    // Given my approval has not yet satisfied all required reviews
    await createPullRequest(biff);
    await review(biff, { author: "reviewer", state: "APPROVED" });

    // When the PR is opened directly
    await page.goto("/pr/example/repo/22");

    // Then the header uses the list's green check mark
    await expect(
      page
        .locator(".pr-review-heading")
        .getByRole("img", { name: "You approved this PR", exact: true }),
    ).toHaveText("✓");
  });

  test("another reviewer's approval uses a blue check", async ({ page, biff }) => {
    // Given the PR is approved by someone else
    await createPullRequest(biff);
    await review(biff, { author: "other", state: "APPROVED" });
    await biff.fakes.pullRequests.update.mutate({ alias, reviewDecision: "APPROVED" });

    // When its header status finishes loading
    await page.goto("/pr/example/repo/22");

    // Then the header distinguishes their approval from mine
    await expect(
      page
        .locator(".pr-review-heading")
        .getByRole("img", { name: "Approved by @other", exact: true }),
    ).toHaveCSS("color", "rgb(130, 180, 255)");
  });

  test("failing CI appears beside the title", async ({ page, biff }) => {
    // Given a failing head check
    await createPullRequest(biff);
    await biff.fakes.checks.create.mutate({ alias, name: "Lint", url: "https://ci.example/lint" });

    // When the PR is opened
    await page.goto("/pr/example/repo/22");

    // Then the header uses the list's red cross
    await expect(
      page.locator(".pr-review-heading").getByRole("button", { name: "CI failing", exact: true }),
    ).toHaveText("×");
  });

  test("passing CI has no failure indicator", async ({ page, biff }) => {
    // Given successful checks
    await createPullRequest(biff);

    const loaded = page.waitForResponse((response) =>
      response.url().includes("/api/trpc/pr.status"),
    );
    await page.goto("/pr/example/repo/22");

    // When the status response arrives
    await loaded;

    // Then no failure is shown
    await expect(page.locator(".pr-review-heading .pr-ci-failing")).toHaveCount(0);
  });

  test("a published approval updates the header without a page refresh", async ({ page, biff }) => {
    // Given a review submission that GitHub is slow to acknowledge
    await createPullRequest(biff);
    const hold = await biff.fakes.githubHolds.create.mutate({ method: "submitReview" });
    await page.goto("/pr/example/repo/22");
    await page.getByRole("button", { name: "PR overview", exact: true }).click();
    const submitted = page.waitForRequest((request) => request.url().includes("/pr.submitReview"));
    await page.getByRole("button", { name: "Approve", exact: true }).click();
    await submitted;

    // When GitHub accepts the approval after the overview has closed
    await biff.fakes.githubHolds.delete.mutate(hold);

    // Then the title reflects the acknowledged approval
    await expect(
      page
        .locator(".pr-review-heading")
        .getByRole("img", { name: "You approved this PR", exact: true }),
    ).toBeVisible();
  });

  test("an unavailable status does not block the PR review", async ({ page, biff }) => {
    // Given GitHub status is unavailable
    await createPullRequest(biff);
    await biff.fakes.githubFailures.create.mutate({
      method: "status",
      message: "Status unavailable",
    });

    // When the PR is opened
    await page.goto("/pr/example/repo/22");

    // Then the review still loads independently
    await expect(page.getByRole("heading", { name: "No changes", exact: true })).toBeVisible();
  });

  test("an unacknowledged approval does not display a check mark", async ({ page, biff }) => {
    // Given GitHub has not yet acknowledged the review submission
    await createPullRequest(biff);
    await biff.fakes.githubHolds.create.mutate({ method: "submitReview" });
    await page.goto("/pr/example/repo/22");
    await page.getByRole("button", { name: "PR overview", exact: true }).click();
    const submitted = page.waitForRequest((request) => request.url().includes("/pr.submitReview"));

    // When the overview closes while publication is pending
    await page.getByRole("button", { name: "Approve", exact: true }).click();
    await submitted;

    // Then the header does not claim approval before it is durable
    await expect(page.locator(".pr-review-heading .pr-approved-check")).toHaveCount(0);
  });

  test("my approval takes precedence when other reviewers also approved", async ({
    page,
    biff,
  }) => {
    // Given both my approval and another reviewer's approval
    await createPullRequest(biff);
    await review(biff, { author: "reviewer", state: "APPROVED" });
    await review(biff, { author: "other", state: "APPROVED" });

    // When the PR is opened
    await page.goto("/pr/example/repo/22");

    // Then one full-green check represents my completed review
    await expect(page.locator(".pr-review-heading .pr-approved-check")).toHaveCSS(
      "color",
      "rgb(54, 208, 120)",
    );
  });

  test("another approval is visible even while required reviews are pending", async ({
    page,
    biff,
  }) => {
    // Given another reviewer approved but required reviews remain
    await createPullRequest(biff);
    await review(biff, { author: "other", state: "APPROVED" });

    // When the PR is opened
    await page.goto("/pr/example/repo/22");

    // Then the blue check names the approver without claiming all reviews are complete
    await expect(page.locator(".pr-review-heading .pr-approved-check")).toHaveAttribute(
      "title",
      "Approved by @other · Awaiting review",
    );
  });

  test("CI failure details are not fetched until requested", async ({ page, biff }) => {
    // Given a failing CI summary
    await createPullRequest(biff);
    await biff.fakes.checks.create.mutate({ alias, name: "Lint", url: "https://ci.example/lint" });
    let detailRequests = 0;
    page.on("request", (request) => {
      if (request.url().includes("/pr.failedChecks")) detailRequests++;
    });
    await page.goto("/pr/example/repo/22");

    // When the header finishes rendering without opening failures
    await page.getByRole("button", { name: "CI failing", exact: true }).waitFor();

    // Then loading the PR does not fetch CI job details
    expect(detailRequests).toEqual(0);
  });

  test("clicking the CI cross lists failed jobs", async ({ page, biff }) => {
    // Given a PR with two failing checks
    await createPullRequest(biff);
    await biff.fakes.checks.create.mutate({ alias, name: "CircleCI / tests", url: circleCiJob });
    await biff.fakes.checks.create.mutate({ alias, name: "Lint", url: "https://ci.example/lint" });
    await page.goto("/pr/example/repo/22");

    // When the red cross is clicked
    await page.getByRole("button", { name: "CI failing", exact: true }).click();

    // Then each failing job is available without another dropdown
    await expect(page.locator(".failed-checks-list a")).toHaveText(["CircleCI / tests↗", "Lint↗"]);
  });

  test("the CI chooser links directly to the provider's failed job", async ({ page, biff }) => {
    // Given a failing CircleCI check
    await createPullRequest(biff);
    await biff.fakes.checks.create.mutate({ alias, name: "CircleCI / tests", url: circleCiJob });
    await page.goto("/pr/example/repo/22");

    // When the failure chooser opens
    await page.getByRole("button", { name: "CI failing", exact: true }).click();

    // Then the job link points to CircleCI instead of the generic PR page
    await expect(page.getByRole("link", { name: "CircleCI / tests", exact: true })).toHaveAttribute(
      "href",
      circleCiJob,
    );
  });

  test("Escape returns focus to the CI cross", async ({ page, biff }) => {
    // Given an open CI chooser with focus on a check
    await createPullRequest(biff);
    await biff.fakes.checks.create.mutate({ alias, name: "Lint", url: "https://ci.example/lint" });
    await page.goto("/pr/example/repo/22");
    const trigger = page.getByRole("button", { name: "CI failing", exact: true });
    await trigger.click();
    await page.getByRole("link", { name: "Lint", exact: true }).focus();

    // When the chooser is dismissed
    await page.keyboard.press("Escape");

    // Then review navigation resumes at the cross
    await expect(trigger).toBeFocused();
  });

  test("failed CI lookups can be retried", async ({ page, biff }) => {
    // Given a failing check whose details GitHub fails to send at first
    await createPullRequest(biff);
    await biff.fakes.checks.create.mutate({
      alias,
      name: "Tests",
      url: "https://ci.example/tests",
    });
    const failure = await biff.fakes.githubFailures.create.mutate({
      method: "failedChecks",
      message: "CI unavailable",
    });
    await page.goto("/pr/example/repo/22");
    await page.getByRole("button", { name: "CI failing", exact: true }).click();
    await activity(page, /Activity: .*attention/).click();
    // And GitHub recovers
    await biff.fakes.githubFailures.delete.mutate(failure);

    // When the reader retries
    await page.getByRole("button", { name: "Retry", exact: true }).click();

    // Then the failed check becomes actionable
    await expect(page.getByRole("link", { name: "Tests", exact: true })).toHaveAttribute(
      "href",
      "https://ci.example/tests",
    );
  });

  test("a changed CI result offers the full GitHub check list", async ({ page, biff }) => {
    // Given a failing summary whose failed check has since passed, so GitHub lists none
    await createPullRequest(biff);
    await biff.fakes.pullRequests.update.mutate({ alias, checks: "Failing" });
    await page.goto("/pr/example/repo/22");

    // When the stale summary's failure chooser opens
    await page.getByRole("button", { name: "CI failing", exact: true }).click();

    // Then GitHub's complete checks remain available
    await expect(
      page.getByRole("link", { name: "All checks on GitHub ↗", exact: true }),
    ).toHaveAttribute("href", "https://github.com/example/repo/pull/22/checks");
  });

  test("a pending re-review replaces the green approval check in the header", async ({
    page,
    biff,
  }) => {
    // Given my earlier approval and an outstanding request to review again
    await createPullRequest(biff);
    await review(biff, { author: "reviewer", state: "APPROVED", submittedAt: earlier });
    await biff.fakes.pullRequests.update.mutate({
      alias,
      reviewDecision: "APPROVED",
      reviewRequested: true,
    });

    // When the PR is opened
    await page.goto("/pr/example/repo/22");

    // Then the header shows a single redo indicator instead of a completed check
    await expect(page.locator(".pr-review-heading [role=img]")).toHaveText("↻");
  });

  test("the re-review indicator explains why my approval is not the current action", async ({
    page,
    biff,
  }) => {
    // Given an outstanding request after my approval
    await createPullRequest(biff);
    await review(biff, { author: "reviewer", state: "APPROVED", submittedAt: earlier });
    await biff.fakes.pullRequests.update.mutate({ alias, reviewRequested: true });

    // When the PR is opened
    await page.goto("/pr/example/repo/22");

    // Then the accessible indicator preserves the approval context in its tooltip
    await expect(
      page.getByRole("img", { name: "Re-review requested", exact: true }),
    ).toHaveAttribute("title", "Re-review requested · you previously approved");
  });

  test("the PR overview calls out a pending re-review beside the submission controls", async ({
    page,
    biff,
  }) => {
    // Given an outstanding request after my approval
    await createPullRequest(biff);
    await review(biff, { author: "reviewer", state: "APPROVED", submittedAt: earlier });
    await biff.fakes.pullRequests.update.mutate({ alias, reviewRequested: true });
    await page.goto("/pr/example/repo/22");
    await page.getByRole("img", { name: "Re-review requested", exact: true }).waitFor();

    // When opening the overview
    await page.getByRole("button", { name: "PR overview", exact: true }).click();

    // Then the prior approval does not obscure the new request
    await expect(page.getByRole("dialog").locator(".pr-rereview-notice")).toHaveText(
      "↻ Re-review requested · you previously approved",
    );
  });

  test("publishing a new review replaces the redo indicator with the retained approval", async ({
    page,
    biff,
  }) => {
    // Given an outstanding request after my approval
    await createPullRequest(biff);
    await review(biff, { author: "reviewer", state: "APPROVED", submittedAt: earlier });
    await biff.fakes.pullRequests.update.mutate({ alias, reviewRequested: true });
    await page.goto("/pr/example/repo/22");
    await page.getByRole("img", { name: "Re-review requested", exact: true }).waitFor();

    // When the re-review is published
    await page.getByRole("button", { name: "PR overview", exact: true }).click();
    await page.getByRole("button", { name: "Approve", exact: true }).click();

    // Then the acknowledged review restores the completed check without a reload
    await expect(page.locator(".pr-review-heading [role=img]")).toHaveText("✓");
  });

  test("the approval tooltip names the reviewer and my requested changes", async ({
    page,
    biff,
  }) => {
    // Given haislip approved while I requested changes
    await createPullRequest(biff);
    await review(biff, { author: "haislip", state: "APPROVED" });
    await review(biff, { author: "reviewer", state: "CHANGES_REQUESTED", body: "Please fix" });
    await biff.fakes.pullRequests.update.mutate({ alias, reviewDecision: "CHANGES_REQUESTED" });

    // When opening the PR
    await page.goto("/pr/example/repo/22");

    // Then the tooltip explains both actors without a vague someone-else label
    await expect(
      page.getByRole("img", { name: "Approved by @haislip", exact: true }),
    ).toHaveAttribute("title", "Approved by @haislip · You requested changes");
  });

  test("the approval tooltip does not attribute someone else's requested changes to me", async ({
    page,
    biff,
  }) => {
    // Given an approval and a change request from two other people
    await createPullRequest(biff);
    await review(biff, { author: "haislip", state: "APPROVED" });
    await review(biff, { author: "other", state: "CHANGES_REQUESTED", body: "Please fix" });
    await biff.fakes.pullRequests.update.mutate({ alias, reviewDecision: "CHANGES_REQUESTED" });

    // When opening the PR
    await page.goto("/pr/example/repo/22");

    // Then the tooltip preserves the overall decision without calling it my review
    await expect(
      page.getByRole("img", { name: "Approved by @haislip", exact: true }),
    ).toHaveAttribute("title", "Approved by @haislip · Changes requested");
  });

  test("an approval Biff hasn't imported yet does not invent an approver identity", async ({
    page,
    biff,
  }) => {
    // Given GitHub reports the PR approved, but its approving review isn't in the conversation
    await createPullRequest(biff);
    await biff.fakes.pullRequests.update.mutate({ alias, reviewDecision: "APPROVED" });

    // When opening the PR
    await page.goto("/pr/example/repo/22");

    // Then the fallback is honest about the status without guessing who approved
    await expect(page.getByRole("img", { name: "Approved", exact: true })).toHaveAttribute(
      "title",
      "Approved",
    );
  });

  test("opening new changes preserves the approved check", async ({ page, biff }) => {
    // Given new reviewable code after my approval
    await pushAfterMyReview(biff, { state: "APPROVED" });

    // When I open the PR without acknowledging anything
    await page.goto("/pr/example/repo/22");

    // Then the approval remains visible beside the new-work pill
    await expect(page.locator(".pr-review-heading")).toHaveText(
      "Expose the review API✓New changes",
    );
  });

  test("the overview offers local acknowledgment beside the submission actions", async ({
    page,
    biff,
  }) => {
    // Given new code after I requested changes
    await pushAfterMyReview(biff, { state: "CHANGES_REQUESTED", body: "Please fix" });

    // When opening the overview
    await page.goto("/pr/example/repo/22");
    await page.getByRole("button", { name: "PR overview", exact: true }).click();

    // Then the fourth action makes its local-only behavior visible
    await expect(
      page
        .getByRole("group", { name: "Submit review", exact: true })
        .getByRole("button", { name: "Mark Reviewed", exact: true }),
    ).toHaveText("Mark ReviewedLocal only");
  });

  test("new changes do not add a notice above the overview", async ({ page, biff }) => {
    // Given new code after a previous comment-only review
    await pushAfterMyReview(biff, { state: "COMMENTED", body: "A few notes" });

    // When opening the overview
    await page.goto("/pr/example/repo/22");
    await page.getByRole("button", { name: "PR overview", exact: true }).click();

    // Then new changes are handled by the action instead of a top-level notice
    await expect(page.getByRole("dialog").locator(".pr-rereview-notice")).toHaveCount(0);
  });

  test("explicit acknowledgment is optimistic and does not block closing the overview", async ({
    page,
    biff,
  }) => {
    // Given new code after my approval
    await pushAfterMyReview(biff, { state: "APPROVED" });
    // And acknowledgments of new changes are held
    const held = await holdRequests(page, "inbox.acknowledgeChanges");
    await page.goto("/pr/example/repo/22");
    await page.getByRole("button", { name: "PR overview", exact: true }).click();

    // When changes are acknowledged and the overview is closed before the save finishes
    await page.getByRole("button", { name: "Mark Reviewed", exact: true }).click();
    await page.keyboard.press("Escape");

    // Then the pill is already hidden while unrelated navigation remains available
    await expect(page.locator(".pr-review-heading .pr-new-changes")).toHaveCount(0);
    await held.waitForHeld(1);
    await held.release();
  });

  test("failed acknowledgment restores the pill and Retry survives closing the overview", async ({
    page,
    biff,
  }) => {
    // Given new code after my approval
    await pushAfterMyReview(biff, { state: "APPROVED" });
    // And acknowledgments fail at first
    const failing = await failRequests(page, "inbox.acknowledgeChanges", "Save unavailable");
    await page.goto("/pr/example/repo/22");
    await page.getByRole("button", { name: "PR overview", exact: true }).click();

    // When the save fails, the overview closes, and the retained operation is retried
    await page.getByRole("button", { name: "Mark Reviewed", exact: true }).click();
    await activity(page, /Activity: .*attention/).waitFor();
    await page.keyboard.press("Escape");
    await page.locator(".pr-review-heading .pr-new-changes").waitFor();
    await failing.stop();
    await activity(page, /Activity: .*attention/).click();
    await page.getByRole("button", { name: "Retry", exact: true }).click();

    // Then the successful retry clears attention without reopening the overview
    await expect(page.locator(".pr-review-heading .pr-new-changes")).toHaveCount(0);
  });

  test("a newer change version stays visible while an older acknowledgment is pending", async ({
    page,
    biff,
  }) => {
    // Given new code after my approval
    await pushAfterMyReview(biff, { state: "APPROVED" });
    // And an acknowledgment of that version, held in flight
    const held = await holdRequests(page, "inbox.acknowledgeChanges");
    await page.goto("/pr/example/repo/22");
    await page.getByRole("button", { name: "PR overview", exact: true }).click();
    await page.getByRole("button", { name: "Mark Reviewed", exact: true }).click();
    await page.keyboard.press("Escape");

    // When another push brings newer code, and a status refresh discovers it
    await biff.fakes.pushes.create.mutate({
      alias,
      files: {
        "a.ts": change("old\n", "new\n"),
        "b.ts": change("old\n", "newer\n"),
        "c.ts": change("old\n", "newest\n"),
      },
    });
    await loadPullRequest(biff);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));

    // Then the older optimistic acknowledgment cannot hide the new changes
    await expect(page.locator(".pr-review-heading .pr-new-changes")).toHaveText("New changes");
    await held.waitForHeld(1);
    await held.release();
  });

  test("a closed PR shows a skull beside the title", async ({ page, biff }) => {
    // Given a PR that was closed without merging
    await createPullRequest(biff);
    await biff.fakes.pullRequests.update.mutate({ alias, state: "CLOSED" });

    // When the PR is opened
    await page.goto("/pr/example/repo/22");

    // Then the header says it's closed
    await expect(
      page
        .locator(".pr-review-heading")
        .getByRole("img", { name: "Closed without merging", exact: true }),
    ).toHaveText("💀");
  });

  test("a merged PR shows a ship beside the title", async ({ page, biff }) => {
    // Given a merged PR
    await createPullRequest(biff);
    await biff.fakes.pullRequests.update.mutate({ alias, state: "MERGED" });

    // When the PR is opened
    await page.goto("/pr/example/repo/22");

    // Then the header says it merged
    await expect(
      page.locator(".pr-review-heading").getByRole("img", { name: "Merged", exact: true }),
    ).toHaveText("🚢");
  });
});

const alias = "example/repo/22";
const pr = { repo: "example/repo", number: 22 };
const circleCiJob =
  "https://app.circleci.com/pipelines/github/example/repo/42/workflows/workflow/jobs/123";
/** When my earlier review was submitted. GitHub dates a new review request now, so the request comes after it. */
const earlier = "2026-01-01T00:00:00Z";

/** PR 22 by `author`, with an empty diff unless `files` changes something. */
async function createPullRequest(
  biff: Biff,
  files: Record<string, FileChange> = {},
): Promise<void> {
  await biff.fakes.pullRequests.create.mutate({
    alias,
    title: "Expose the review API",
    author: "author",
    files,
  });
}

/** A review on PR 22, as someone submitted it on GitHub. */
async function review(biff: Biff, fields: Omit<ReviewInput, "alias">): Promise<void> {
  await biff.fakes.reviews.create.mutate({ alias, ...fields });
}

/**
 * I reviewed PR 22 at its first head, and then a push added new code to review.
 *
 * Biff notices new code by comparing classified diffs, so it first loads the PR at the reviewed
 * head, as it does when I have the PR open. Then it loads the pushed head, which finds the new file.
 */
async function pushAfterMyReview(
  biff: Biff,
  fields: Pick<ReviewInput, "state" | "body">,
): Promise<void> {
  await createPullRequest(biff, { "a.ts": change("old\n", "new\n") });
  await review(biff, { author: "reviewer", submittedAt: earlier, ...fields });
  await loadPullRequest(biff);
  await biff.fakes.pushes.create.mutate({
    alias,
    files: { "a.ts": change("old\n", "new\n"), "b.ts": change("old\n", "newer\n") },
  });
  await loadPullRequest(biff);
}

/** Load PR 22 as a reader's browser would, and wait until the server has classified and refreshed it. */
async function loadPullRequest(biff: Biff): Promise<void> {
  await biff.api.pr.openDiff.query({ pr });
  await expect
    .poll(async () => (await biff.api.review.reconciliation.query({ review: pr })).state)
    .toBe("ready");
  await biff.api.pr.status.query({ pr, refresh: true });
  await expect
    .poll(async () => (await biff.api.pr.status.query({ pr })).sync.refreshing)
    .toBe(false);
}

/** A file's text before and after the change. */
function change(before: string, after: string): FileChange {
  return { before, after };
}
