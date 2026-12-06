import { parsePatchFiles } from "@pierre/diffs";
import { identifyHunks } from "../../../src/shared/diffs/hunkIdentity";
import type { InboxAction } from "../../../src/shared/inbox/inbox";
import type { PullRequestInput, ReviewInput } from "../../support/testRouter";
import { activity } from "../fixtures/activity";
import { holdRequests } from "../support/requests";
import { expect, test, type Biff } from "../support/server";

test.describe("Personal PR inbox", () => {
  test("Archive hides a PR until the Archived filter is selected", async ({ page, biff }) => {
    // Given the first PR's action menu
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/prs");
    await page.getByLabel("Actions for PR 1", { exact: true }).click();

    // When the reader archives it and selects Archived
    await page.getByRole("button", { name: "Archive", exact: true }).click();
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor({ state: "hidden" });
    await page.getByRole("link", { name: "Archived 1", exact: true }).click();

    // Then only the archived PR is listed
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR"]);
  });

  test("undo restores an archived PR", async ({ page, biff }) => {
    // Given an archived PR
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/prs");
    await page.getByLabel("Actions for PR 1", { exact: true }).click();
    await page.getByRole("button", { name: "Archive", exact: true }).click();
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor({ state: "hidden" });

    // When the reader undoes that action
    await page.getByRole("button", { name: "Undo", exact: true }).click();

    // Then the PR is visible again
    await expect(page.getByRole("link", { name: "First PR", exact: true })).toBeVisible();
  });

  test("snoozing with s focuses the next PR", async ({ page, biff }) => {
    // Given focus on the first PR
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/prs");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();

    // When the reader snoozes it
    await page.keyboard.press("s");

    // Then triage continues on the second PR
    await expect(page.getByRole("link", { name: "Second PR", exact: true })).toBeFocused();
  });

  test("u no longer marks the focused PR unread", async ({ page, biff }) => {
    // Given an outstanding review without unread replies
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/prs");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();

    // When the reader presses the removed shortcut
    await page.keyboard.press("u");

    // Then message unread state is unaffected
    await expect(page.locator(".unread-thread-trigger")).toHaveCount(0);
  });

  test("refreshes update badges without moving focused rows", async ({ page, biff }) => {
    // Given focus on the second PR
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/prs");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();
    await page.keyboard.press("j");

    // When two people comment on different lines of it, and Biff's next poll reads their comments
    for (const [author, path] of [
      ["alice", "a.ts"],
      ["bob", "b.ts"],
    ])
      await biff.fakes.comments.create.mutate({ alias: alias(2), author, body: "Hmm", path });
    await biff.api.inbox.refresh.mutate({ tab: "authored" });
    await page.getByRole("button", { name: "2 unread threads on PR 2", exact: true }).waitFor();

    // Then the rows retain their order during keyboard navigation
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR", "Second PR"]);
  });

  test("a failed refresh leaves cached PRs usable", async ({ page, biff }) => {
    // Given cached PRs already on screen
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/prs");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();

    // When a background refresh reports an outage
    await biff.fakes.githubFailures.create.mutate({
      method: "searchPullRequests",
      message: "GitHub unavailable",
    });
    await biff.api.inbox.refresh.mutate({ tab: "authored" });
    await activity(page, /Activity: .*attention/).waitFor();

    // Then the cached queue remains visible
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR", "Second PR"]);
  });

  test("S unsnoozes the focused PR", async ({ page, biff }) => {
    // Given a focused snoozed PR
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await triage(biff, 1, { action: "snooze" });
    await page.goto("/prs?filter=snoozed");
    await expect(page.getByRole("link", { name: "First PR", exact: true })).toBeFocused();
    // When the reader toggles snooze off
    await page.keyboard.press("Shift+s");
    // Then it leaves the snoozed queue
    await expect(page.getByRole("link", { name: "Snoozed 0", exact: true })).toBeVisible();
  });

  test("A archives the focused PR", async ({ page, biff }) => {
    // Given focus on the first active PR
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/prs");
    await expect(page.getByRole("link", { name: "First PR", exact: true })).toBeFocused();
    // When the reader archives it
    await page.keyboard.press("Shift+a");
    // Then it joins the archived queue
    await expect(page.getByRole("link", { name: "Archived 1", exact: true })).toBeVisible();
  });

  test("a restores the focused archived PR", async ({ page, biff }) => {
    // Given a focused archived PR
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await triage(biff, 1, { action: "archive" });
    await page.goto("/prs?filter=archived");
    await expect(page.getByRole("link", { name: "First PR", exact: true })).toBeFocused();
    // When the reader restores it
    await page.keyboard.press("a");
    // Then it leaves the archived queue
    await expect(page.getByRole("link", { name: "Archived 0", exact: true })).toBeVisible();
  });

  test("archived PRs are excluded from the active inbox", async ({ page, biff }) => {
    // Given one PR that merged eight days ago, which the inbox archived by itself
    await openMyPullRequest(biff, 1, "First PR", { state: "MERGED", closedAt: daysAgo(8) });
    await track(biff, 1);
    // And one active PR
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);

    // When the default inbox opens
    await page.goto("/prs");

    // Then only active work is listed
    await expect(page.locator(".pr-list .card-title")).toHaveText(["Second PR"]);
  });

  test("archived history can be searched using the existing PR filter", async ({ page, biff }) => {
    // Given two PRs that merged eight days ago, which the inbox archived by itself
    for (const [number, title] of [
      [1, "First PR"],
      [2, "Second PR"],
    ] as const) {
      await openMyPullRequest(biff, number, title, { state: "MERGED", closedAt: daysAgo(8) });
      await track(biff, number);
    }
    await syncInbox(biff);
    await page.goto("/prs");

    // When the reader opens Archived and searches by title
    await page.getByRole("link", { name: "Archived 2", exact: true }).click();
    await page.getByLabel("Filter PRs").fill("Second");

    // Then the matching historical review remains available
    await expect(page.locator(".pr-list .card-title")).toHaveText(["Second PR"]);
  });

  test("Enter in the filter focuses the first matching PR", async ({ page, biff }) => {
    // Given a review queue filtered to the second PR
    await requestMyReview(biff, 1, "First PR");
    await requestMyReview(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/needs-review");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();
    await page.getByLabel("Filter PRs").fill("Second");

    // When the reader presses Enter in the filter
    await page.getByLabel("Filter PRs").press("Enter");

    // Then focus moves to the first visible PR
    await expect(page.getByRole("link", { name: "Second PR", exact: true })).toBeFocused();
  });

  test("j continues row navigation after Enter in the filter", async ({ page, biff }) => {
    // Given a filtered review queue
    await requestMyReview(biff, 1, "First PR");
    await requestMyReview(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/needs-review");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();
    await page.getByLabel("Filter PRs").fill("PR");

    // When the reader enters the results and moves down
    await page.getByLabel("Filter PRs").press("Enter");
    await page.keyboard.press("j");

    // Then the next matching PR has focus
    await expect(page.getByRole("link", { name: "Second PR", exact: true })).toBeFocused();
  });

  test("Enter keeps focus in the filter when no PRs match", async ({ page, biff }) => {
    // Given a review queue with no filter matches
    await requestMyReview(biff, 1, "First PR");
    await requestMyReview(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/needs-review");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();
    await page.getByLabel("Filter PRs").fill("No matching PR");

    // When the reader presses Enter in the filter
    await page.getByLabel("Filter PRs").press("Enter");

    // Then the filter retains focus so the reader can change it
    await expect(page.getByLabel("Filter PRs")).toBeFocused();
  });

  test("All includes read history, snoozed PRs, and archives", async ({ page, biff }) => {
    // Given archived and snoozed PRs with no active Todo rows
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await triage(biff, 1, { action: "archive" });
    await triage(biff, 2, { action: "snooze" });

    // When viewing All
    await page.goto("/prs?filter=all");

    // Then both saved PRs remain accessible
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR", "Second PR"]);
  });

  test("status counts span all authors and switching status picks a matching author", async ({
    page,
    biff,
  }) => {
    // Given alice's PR and bob's PR both request my review
    await requestMyReview(biff, 1, "First PR", { author: "alice" });
    await requestMyReview(biff, 2, "Second PR", { author: "bob", files: oneChange });
    // And I flagged a hunk in bob's PR for follow-up
    await flagFirstHunk(biff, 2);
    await syncInbox(biff);
    await page.goto("/needs-review?author=alice");
    await expect(page.getByRole("link", { name: "Todo 2", exact: true })).toBeVisible();

    // When the primary status is changed to follow-ups
    await page.getByRole("link", { name: "Follow-ups 1", exact: true }).click();

    // Then the secondary author list contains only the matching author
    await expect(
      page.getByRole("navigation", { name: "Review authors" }).getByRole("link"),
    ).toHaveText(["All", /^bob /]);
  });

  test("an archive saves in the background while another PR remains usable", async ({
    page,
    biff,
  }) => {
    // Given an archive request held on its way to the server
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await holdRequests(page, "inbox.triage");
    await page.goto("/prs");
    await page.getByRole("link", { name: "First PR", exact: true }).focus();

    // When archiving before the response arrives
    const sent = page.waitForRequest((request) => request.url().includes("/inbox.triage"));
    await page.keyboard.press("a");
    await sent;

    // Then the next PR is immediately ready for triage
    await expect(page.getByRole("link", { name: "Second PR", exact: true })).toBeFocused();
  });

  test("failed archive restores the row and retries from a different filter", async ({
    page,
    biff,
  }) => {
    // Given an archive request that will fail after navigation
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    const held = await holdRequests(page, "inbox.triage");
    await page.goto("/prs");
    await page.getByRole("link", { name: "First PR", exact: true }).focus();

    // When archive fails while viewing All, then Retry succeeds
    await page.keyboard.press("a");
    await page.getByRole("link", { name: "All 2", exact: true }).click();
    await held.fail("Archive unavailable");
    await activity(page, /Activity: .*attention/).click();
    await page.getByRole("button", { name: "Retry", exact: true }).waitFor();
    await expect(page.getByRole("link", { name: "Todo 2", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Retry", exact: true }).click();

    // Then the archive is retained after retry
    await expect(page.getByRole("link", { name: "Archived 1", exact: true })).toBeVisible();
  });

  test("archive then restore sends writes in order and retains the latest intent", async ({
    page,
    biff,
  }) => {
    // Given held archive writes and an All view where the row remains accessible
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    const held = await holdRequests(page, "inbox.triage");
    await page.goto("/prs?filter=all");
    await page.getByRole("link", { name: "First PR", exact: true }).focus();

    // When reversing the archive before its response
    await page.keyboard.press("a");
    await page.keyboard.press("a");
    await expect(page.getByRole("link", { name: "Archived 0", exact: true })).toBeVisible();
    await held.release();

    // Then the server receives the archive followed by the latest restore, and keeps the restore
    const list = await biff.api.inbox.list.query({ tab: "authored" });
    expect(list.prs.find((pr) => pr.number === 1)?.personal.archived).toEqual(false);
  });

  test("the archive toast disappears after five seconds", async ({ page, biff }) => {
    // Given an acknowledged archive action
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.clock.install();
    await page.goto("/prs");
    await page.getByLabel("Actions for PR 1", { exact: true }).click();
    await page.getByRole("button", { name: "Archive", exact: true }).click();
    await page.getByRole("button", { name: "Undo", exact: true }).waitFor();

    // When the toast's five seconds pass
    await page.clock.fastForward(5_000);

    // Then the notification disappears
    await expect(page.locator(".inbox-notice")).toHaveCount(0);
  });

  test("Needs Review sorts older snapshots oldest activity first regardless of follow-ups", async ({
    page,
    biff,
  }) => {
    // Given an older PR with a follow-up, and a newer PR, neither with an opening date
    await requestMyReview(biff, 1, "First PR", {
      updatedAt: "2026-10-18T00:00:00Z",
      files: oneChange,
    });
    await flagFirstHunk(biff, 1);
    await requestMyReview(biff, 2, "Second PR", { updatedAt: "2026-10-19T00:00:00Z" });
    await syncInbox(biff);

    // When the review queue opens
    await page.goto("/needs-review");

    // Then missing creation dates fall back to oldest activity first
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR", "Second PR"]);
  });

  test("j keeps the complete final PR row in view", async ({ page, biff }) => {
    // Given a list longer than the viewport
    for (let number = 1; number <= 12; number++)
      await openMyPullRequest(biff, number, `PR ${number}`);
    await syncInbox(biff);
    await page.setViewportSize({ width: 1200, height: 600 });
    await page.goto("/prs");
    await page.locator(".pr-list .card-title").first().focus();
    // And the Geist web font has loaded. Under load it can arrive after the j presses, and its
    // metrics move the rows by a pixel, leaving the last row 99.5% visible.
    await page.evaluate(() => document.fonts.ready);

    // When moving to the last PR with j
    for (let index = 1; index < 12; index++) await page.keyboard.press("j");

    // Then the entire selected row is visible
    await expect(page.locator(".pr-card").last()).toBeInViewport({ ratio: 1 });
  });

  test("Needs Review remembers its filter, author, and search on return", async ({
    page,
    biff,
  }) => {
    // Given a selected author, status filter, and search
    await requestMyReview(biff, 1, "First PR", { author: "alice" });
    await requestMyReview(biff, 2, "Second PR", { author: "bob" });
    await syncInbox(biff);
    await page.goto("/needs-review?filter=all&author=bob");
    await page.getByLabel("Filter PRs").fill("PR");
    await expect(page.locator(".pr-list .card-title")).toHaveText(["Second PR"]);

    // When visiting another queue and returning without URL filters
    await page.goto("/prs");
    await page.getByLabel("Filter PRs").fill("First");
    await page.goto("/needs-review");

    // Then the Needs Review selection is restored independently of My PRs
    await expect(page.getByLabel("Filter PRs")).toHaveValue("PR");
    await expect(page.locator(".inbox-filters .active")).toHaveText("All 2");
    await expect(page.locator(".pr-list .card-title")).toHaveText(["Second PR"]);
  });

  test("explicit URL selections override remembered inbox filters", async ({ page, biff }) => {
    // Given a remembered All filter for Bob
    await requestMyReview(biff, 1, "First PR", { author: "alice" });
    await requestMyReview(biff, 2, "Second PR", { author: "bob" });
    await syncInbox(biff);
    await page.goto("/needs-review?filter=all&author=bob");
    await expect(page.locator(".pr-list .card-title")).toHaveText(["Second PR"]);

    // When opening an explicit Todo link for Alice and then returning
    await page.goto("/needs-review?filter=todo&author=alice");
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR"]);
    await page.goto("/needs-review");

    // Then the explicit selection becomes the remembered selection
    await expect(page.locator(".inbox-filters .active")).toHaveText("Todo 2");
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR"]);
  });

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

  test("a re-requested review returns to Todo on the next inbox poll", async ({ page, biff }) => {
    // Given an acknowledged archive whose saved state has reached the browser
    await requestMyReview(biff, 1, "First PR");
    await requestMyReview(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/needs-review?filter=todo");
    const saved = page.waitForResponse(
      async (response) =>
        response.url().includes("/api/trpc/inbox.list") &&
        (await response.json()).result.data.prs.find((pr: { number: number }) => pr.number === 1)
          ?.personal.archived,
    );
    await page.getByRole("link", { name: "First PR", exact: true }).focus();
    await page.keyboard.press("a");
    await saved;
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor({ state: "hidden" });

    // When GitHub requests my review again, and Biff's next poll sees the new request
    await biff.fakes.pullRequests.update.mutate({ alias: alias(1), reviewRequested: true });
    await biff.api.inbox.refresh.mutate({ tab: "requested" });

    // Then polling returns the review without a manual refresh or navigation
    await expect(page.getByRole("link", { name: "First PR", exact: true })).toBeVisible();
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

  test("new changes alone return a previously approved PR to Todo", async ({ page, biff }) => {
    // Given no outstanding request, messages, or follow-ups
    // And a push of new code after my approval
    await pushAfterMyApproval(biff);
    await syncInbox(biff);

    // When Needs Review opens
    await page.goto("/needs-review");

    // Then the Todo row explains the new work while retaining my approval
    await expect(
      page.locator('[data-pr-id="example/repo/1"] .inbox-badges > span').first(),
    ).toHaveText("New changes · you previously approved · Approved by @reviewer");
  });

  test("acknowledged new changes stay out of Todo after the inbox reloads", async ({
    page,
    biff,
  }) => {
    // Given new changes as the PR's only Todo reason
    await pushAfterMyApproval(biff);
    await syncInbox(biff);
    await page.goto("/needs-review");
    await page.getByLabel("Actions for PR 1", { exact: true }).click();
    await page.getByRole("button", { name: "PR overview", exact: true }).click();

    // When acknowledgment succeeds, the overview closes, and the inbox reloads
    await page.getByRole("button", { name: "Mark Reviewed", exact: true }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Activity: Saved", exact: true })
      .waitFor();
    const refreshed = page.waitForResponse((response) =>
      response.url().includes("/api/trpc/inbox.list"),
    );
    await page.keyboard.press("Escape");
    await refreshed;

    // Then the reloaded queue keeps the acknowledged PR out of Todo
    await expect(page.locator('[data-pr-id="example/repo/1"]')).toHaveCount(0);
  });

  test("Needs Review lists PRs oldest opened first regardless of recent activity", async ({
    page,
    biff,
  }) => {
    // Given a newer PR before an older PR on GitHub
    await requestMyReview(biff, 1, "First PR", { createdAt: "2026-10-15T00:00:00Z" });
    // And the oldest PR also has the most recent activity
    await requestMyReview(biff, 2, "Second PR", {
      createdAt: "2026-10-01T00:00:00Z",
      updatedAt: "2026-10-19T00:00:00Z",
    });
    await syncInbox(biff);

    // When the review queue opens
    await page.goto("/needs-review?author=all");

    // Then opening dates, not snapshot order or activity dates, determine review order
    await expect(page.locator(".pr-list .card-title")).toHaveText(["Second PR", "First PR"]);
  });

  test("My PRs lists PRs with the same opening date in a stable order", async ({ page, biff }) => {
    // Given equal opening dates, with the second PR opened on GitHub first
    await openMyPullRequest(biff, 2, "Second PR", { createdAt: "2026-10-01T00:00:00Z" });
    // And different activity dates that must not break the tie
    await openMyPullRequest(biff, 1, "First PR", {
      createdAt: "2026-10-01T00:00:00Z",
      updatedAt: "2026-10-19T00:00:00Z",
    });
    await syncInbox(biff);

    // When My PRs opens
    await page.goto("/prs");

    // Then the PR identity breaks ties consistently
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR", "Second PR"]);
  });

  test("My PRs lists PRs newest opened first regardless of recent activity", async ({
    page,
    biff,
  }) => {
    // Given an older PR before a newer PR on GitHub
    // And the oldest PR has the most recent activity
    await openMyPullRequest(biff, 1, "First PR", {
      createdAt: "2026-10-01T00:00:00Z",
      updatedAt: "2026-10-19T00:00:00Z",
    });
    await openMyPullRequest(biff, 2, "Second PR", { createdAt: "2026-10-15T00:00:00Z" });
    await syncInbox(biff);

    // When My PRs opens
    await page.goto("/prs");

    // Then the newest work appears first rather than the most recently updated work
    await expect(page.locator(".pr-list .card-title")).toHaveText(["Second PR", "First PR"]);
  });

  test("My PRs sorts older snapshots newest activity first", async ({ page, biff }) => {
    // Given PRs without opening dates and newer activity on the second PR
    await openMyPullRequest(biff, 1, "First PR", { updatedAt: "2026-10-18T00:00:00Z" });
    await openMyPullRequest(biff, 2, "Second PR", { updatedAt: "2026-10-19T00:00:00Z" });
    await syncInbox(biff);

    // When My PRs opens
    await page.goto("/prs");

    // Then missing creation dates fall back to newest activity first
    await expect(page.locator(".pr-list .card-title")).toHaveText(["Second PR", "First PR"]);
  });

  test("switching to Needs Review sets its window title", async ({ page }) => {
    // Given My PRs is open
    await page.goto("/prs");

    // When navigating to Needs Review without reloading
    await page
      .getByRole("navigation", { name: "Main navigation" })
      .getByRole("link", { name: "Needs Review", exact: true })
      .click();

    // Then the window identifies the review queue
    await expect(page).toHaveTitle("Needs Review — Biff");
  });

  test("switching to My PRs sets its window title", async ({ page }) => {
    // Given Needs Review is open
    await page.goto("/needs-review");

    // When navigating to My PRs without reloading
    await page
      .getByRole("navigation", { name: "Main navigation" })
      .getByRole("link", { name: "My PRs", exact: true })
      .click();

    // Then the window identifies the authored queue
    await expect(page).toHaveTitle("My PRs — Biff");
  });

  test("returning focus reads the local queue without forcing GitHub refresh", async ({
    page,
    biff,
  }) => {
    // Given an already loaded dashboard
    await openMyPullRequest(biff, 1, "First PR");
    await openMyPullRequest(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/prs");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();
    const reads: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (path.includes("inbox.list")) reads.push("queue");
      if (path.includes("inbox.refresh")) reads.push("refresh");
    });
    // When focus repeatedly returns to the tab
    await page.evaluate(() => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("focus"));
    });
    await expect.poll(() => reads.length).toBeGreaterThanOrEqual(2);
    // Then focus uses local reads instead of bypassing the backend refresh deadline
    expect(reads.every((read) => read === "queue")).toEqual(true);
  });

  test("Waiting lists author handoffs separately from Todo", async ({ page, biff }) => {
    // Given a reviewed PR handed back to its author three days ago
    await handBackToAuthor(biff, 1, "First PR", daysAgo(3));
    await requestMyReview(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/needs-review?author=all");
    // When the reader selects Waiting
    await page.getByRole("link", { name: "Waiting 1", exact: true }).click();
    // Then only the author's outstanding work is listed
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR"]);
  });

  test("Waiting shows the age of my review rather than recent PR activity", async ({
    page,
    biff,
  }) => {
    // Given a handoff three days ago, on a PR that GitHub says was updated just now
    await handBackToAuthor(biff, 1, "First PR", daysAgo(3));
    await syncInbox(biff);
    // When the Waiting filter opens
    await page.goto("/needs-review?filter=waiting");
    // Then incidental PR updates do not hide the stalled handoff
    await expect(
      page.locator('[data-pr-id="example/repo/1"] .inbox-badges > span').first(),
    ).toHaveText("Waiting on author · reviewed 3d ago");
  });

  test("unread replies can put a Waiting PR in Todo without ending the handoff", async ({
    page,
    biff,
  }) => {
    // Given a waiting PR with a new reply in my conversation
    await handBackToAuthor(biff, 1, "First PR", daysAgo(3));
    await replyToMyComment(biff, 1);
    await requestMyReview(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/needs-review?filter=waiting");
    // When the reader checks Todo
    await page.getByRole("link", { name: "Todo 2", exact: true }).click();
    // Then the reply needs attention while the author still owns the code changes
    await expect(
      page.locator('[data-pr-id="example/repo/1"] .inbox-badges > span').first(),
    ).toHaveText("Waiting on author · reviewed 3d ago");
  });

  test("a fresh review request moves a waiting PR back to Todo on polling", async ({
    page,
    biff,
  }) => {
    // Given an author handoff displayed in Waiting
    await handBackToAuthor(biff, 1, "First PR", daysAgo(3));
    await requestMyReview(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.goto("/needs-review?filter=waiting");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();
    // When GitHub requests my review again without new code, and Biff's next poll sees it
    await biff.fakes.pullRequests.update.mutate({ alias: alias(1), reviewRequested: true });
    await biff.api.inbox.refresh.mutate({ tab: "requested" });
    await page.getByRole("link", { name: "Waiting 0", exact: true }).waitFor();
    await page.getByRole("link", { name: "Todo 2", exact: true }).click();
    // Then the PR is ready for another review without a page reload
    await expect(page.getByRole("link", { name: "First PR", exact: true })).toBeVisible();
  });

  test("snoozed and archived handoffs are excluded from Waiting", async ({ page, biff }) => {
    // Given two author handoffs hidden by personal choices
    await handBackToAuthor(biff, 1, "First PR", daysAgo(3));
    await handBackToAuthor(biff, 2, "Second PR", daysAgo(3));
    await syncInbox(biff);
    // And one PR is snoozed while the other is archived
    await triage(biff, 1, { action: "snooze" });
    await triage(biff, 2, { action: "archive" });
    // When the Waiting filter opens
    await page.goto("/needs-review?filter=waiting");
    // Then neither handoff overrides those choices
    await expect(page.locator(".pr-list .card-title")).toHaveCount(0);
  });

  test("the status filters fit narrow screens with the new Waiting tab", async ({ page, biff }) => {
    // Given a phone-width viewport
    await requestMyReview(biff, 1, "First PR");
    await requestMyReview(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.setViewportSize({ width: 390, height: 900 });
    // When the PR inbox opens
    await page.goto("/needs-review");
    // Then the entire status selector remains reachable without horizontal clipping
    await expect(page.getByRole("navigation", { name: "Inbox filters" })).toBeInViewport({
      ratio: 1,
    });
  });

  test("the inbox statuses omit the redundant Unread filter", async ({ page, biff }) => {
    // Given a populated PR inbox
    await requestMyReview(biff, 1, "First PR");
    await requestMyReview(biff, 2, "Second PR");
    await syncInbox(biff);
    // When the dashboard opens
    await page.goto("/needs-review");
    // Then unread discussion is not presented as a separate work queue
    await expect(
      page.getByRole("navigation", { name: "Inbox filters" }).getByRole("link"),
    ).toHaveText(["Todo 2", "Waiting 0", "Follow-ups 0", "Snoozed 0", "Archived 0", "All 2"]);
  });

  test("old Unread links fall back to Todo", async ({ page, biff }) => {
    // Given a bookmarked link to the removed filter
    await requestMyReview(biff, 1, "First PR");
    await requestMyReview(biff, 2, "Second PR");
    await syncInbox(biff);
    // When the reader opens it
    await page.goto("/needs-review?filter=unread");
    // Then the default work queue is selected instead of an empty or hidden filter
    await expect(page.locator(".inbox-filters .active")).toHaveText("Todo 2");
  });

  test("remembered Unread selections fall back to Todo", async ({ page, biff }) => {
    // Given an old browser preference for the removed filter
    await requestMyReview(biff, 1, "First PR");
    await requestMyReview(biff, 2, "Second PR");
    await syncInbox(biff);
    await page.addInitScript(() =>
      localStorage.setItem(
        "biff:inbox-selection:requested",
        JSON.stringify({ mode: "unread", author: "all", search: "" }),
      ),
    );
    // When the reader returns without explicit URL filters
    await page.goto("/needs-review");
    // Then the preference cannot preserve the removed status
    await expect(page.locator(".inbox-filters .active")).toHaveText("Todo 2");
  });

  test("unread discussion still appears in Todo with its thread badge", async ({ page, biff }) => {
    // Given a PR whose only work is an unread reply
    await openTheirPullRequest(biff, 1, "First PR");
    await replyToMyComment(biff, 1);
    await track(biff, 1);
    await syncInbox(biff);
    // When the default review queue opens
    await page.goto("/needs-review");
    // Then removing the filter does not remove the row or its conversation shortcut
    await expect(
      page.getByRole("button", { name: "1 unread threads on PR 1", exact: true }),
    ).toBeVisible();
  });

  test("the URL box opens a PR after registering it with the inbox", async ({ page, biff }) => {
    // Given the dashboard's manual recovery form, and a PR that changes reviews.ts
    await openTheirPullRequest(biff, 12, "Reviews", {
      files: { "reviews.ts": { before: "old\n", after: "new\n" } },
    });
    await page.goto("/prs");
    await page.getByLabel("GitHub PR URL").fill("https://github.com/example/repo/pull/12");

    // When the reader registers and opens the PR
    await page.getByRole("button", { name: "Open PR", exact: true }).click();

    // Then the form reaches the requested review
    await expect(page).toHaveURL("/pr/example/repo/12/f/reviews.ts");
  });

  test("failed URL recovery keeps the error available for retry", async ({ page, biff }) => {
    // Given a PR lookup that GitHub cannot complete
    await openTheirPullRequest(biff, 12, "Reviews");
    await biff.fakes.githubFailures.create.mutate({
      method: "trackedPullRequests",
      message: "GitHub unavailable",
    });
    await page.goto("/prs");
    await page.getByLabel("GitHub PR URL").fill("https://github.com/example/repo/pull/12");

    // When registration fails
    await page.getByRole("button", { name: "Open PR", exact: true }).click();

    // Then Activity reports the failure with a Retry action instead of navigating away
    await expect(
      page.locator(".activity-panel .activity-entry").filter({ hasText: "Open PR from URL" }),
    ).toHaveText("Open PR from URLGitHub unavailableRetry");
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

/** A one-line change in `a.ts`, which gives a PR one hunk to flag. */
const oneChange = { "a.ts": { before: "old\n", after: "new\n" } };

/** When my earlier review was submitted. GitHub dates a new review request now, so the request comes after it. */
const earlier = "2026-01-01T00:00:00Z";

/** The alias of PR `number` in `example/repo`. */
function alias(number: number): string {
  return `example/repo/${number}`;
}

/** An ISO time `days` days before now. */
function daysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

/**
 * Open a PR that the reader wrote, which puts it in My PRs.
 *
 * Each PR gets its own head, such as `0…02` for PR 2, because GitHub serves one diff per base and head.
 */
async function openMyPullRequest(
  biff: Biff,
  number: number,
  title: string,
  fields: Partial<PullRequestInput> = {},
): Promise<void> {
  await biff.fakes.pullRequests.create.mutate({
    alias: alias(number),
    title,
    files: {},
    author: "reviewer",
    head: number.toString(16).padStart(40, "0"),
    ...fields,
  });
}

/** Open someone else's PR that doesn't ask for the reader's review. */
async function openTheirPullRequest(
  biff: Biff,
  number: number,
  title: string,
  fields: Partial<PullRequestInput> = {},
): Promise<void> {
  await openMyPullRequest(biff, number, title, { author: "author", ...fields });
}

/** Open someone else's PR that requests the reader's review, which puts it in Needs Review. */
async function requestMyReview(
  biff: Biff,
  number: number,
  title: string,
  fields: Partial<PullRequestInput> = {},
): Promise<void> {
  await openTheirPullRequest(biff, number, title, { reviewRequested: true, ...fields });
}

/** Submit a review of PR `number` on GitHub. */
async function review(
  biff: Biff,
  number: number,
  fields: Omit<ReviewInput, "alias">,
): Promise<void> {
  await biff.fakes.reviews.create.mutate({ alias: alias(number), ...fields });
}

/**
 * Have Biff read both inbox tabs from GitHub, as its background poll does, and wait for both reads to finish.
 *
 * Without it, the page's first read starts the sync and shows an empty list until its next poll.
 */
async function syncInbox(biff: Biff): Promise<void> {
  for (const tab of ["authored", "requested"] as const) {
    await biff.api.inbox.refresh.mutate({ tab });
    await expect
      .poll(async () => (await biff.api.inbox.list.query({ tab })).refreshing)
      .toBe(false);
  }
}

/** Keep PR `number` in the inbox, as opening it by URL does, even when GitHub's searches don't find it. */
async function track(biff: Biff, number: number): Promise<void> {
  await biff.api.inbox.track.mutate({ pr: { repo: "example/repo", number } });
}

/** Archive, snooze or restore PR `number`, as the inbox's buttons do. */
async function triage(biff: Biff, number: number, change: InboxAction): Promise<void> {
  await biff.api.inbox.triage.mutate({ pr: { repo: "example/repo", number }, change });
}

/** Load PR `number` as a reader's browser would, and wait until the server has classified its diff. */
async function loadPullRequest(biff: Biff, number: number): Promise<void> {
  const pr = { repo: "example/repo", number };
  await biff.api.pr.openDiff.query({ pr });
  await expect
    .poll(async () => (await biff.api.review.reconciliation.query({ review: pr })).state)
    .toBe("ready");
}

/** Flag PR `number`'s first hunk for follow-up, as pressing f in its review does. */
async function flagFirstHunk(biff: Biff, number: number): Promise<void> {
  await loadPullRequest(biff, number);
  const github = await biff.fakes.pullRequests.read.query({ alias: alias(number) });
  const files = parsePatchFiles(github.patch, undefined, true).flatMap((entry) => entry.files);
  const [hunk] = await identifyHunks(files);
  await biff.api.review.setFollowUp.mutate({
    review: { repo: "example/repo", number },
    enabled: true,
    target: {
      type: "hunk",
      head: github.activity.head,
      identity: {
        path: hunk!.path,
        hash: hunk!.hash,
        oldLine: hunk!.oldLine,
        newLine: hunk!.newLine,
        duplicate: hunk!.duplicate,
      },
    },
  });
}

/**
 * I approved PR 1, which no longer requests my review, and then a push added new code to review.
 *
 * Biff notices new code by comparing classified diffs, so it first loads the PR at the approved
 * head, as it does when I have the PR open. Then it loads the pushed head, which finds the new file.
 */
async function pushAfterMyApproval(biff: Biff): Promise<void> {
  await openTheirPullRequest(biff, 1, "First PR", { files: oneChange });
  await review(biff, 1, { author: "reviewer", state: "APPROVED", submittedAt: earlier });
  await track(biff, 1);
  await loadPullRequest(biff, 1);
  await biff.fakes.pushes.create.mutate({
    alias: alias(1),
    files: { ...oneChange, "b.ts": { before: "old\n", after: "newer\n" } },
  });
  await loadPullRequest(biff, 1);
}

/**
 * Hand someone else's PR back to its author: I requested changes on it at `submittedAt`.
 *
 * GitHub no longer requests my review, so its searches don't find the PR. The inbox keeps it because
 * I opened it.
 */
async function handBackToAuthor(
  biff: Biff,
  number: number,
  title: string,
  submittedAt: string,
): Promise<void> {
  await openTheirPullRequest(biff, number, title);
  await review(biff, number, {
    author: "reviewer",
    state: "CHANGES_REQUESTED",
    body: "Please fix",
    submittedAt,
  });
  await track(biff, number);
}

/** I commented on a line of PR `number`, and its author replied. I haven't read the reply yet. */
async function replyToMyComment(biff: Biff, number: number): Promise<void> {
  const mine = await biff.fakes.comments.create.mutate({
    alias: alias(number),
    author: "reviewer",
    body: "Why this?",
    path: "a.ts",
    line: 1,
  });
  await biff.fakes.comments.create.mutate({
    alias: alias(number),
    author: "author",
    body: "Because",
    inReplyTo: mine.id,
  });
}
