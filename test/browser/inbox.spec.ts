import { chromium, expect, test, type Browser, type Page } from "@playwright/test";
import type { InboxPR, PersonalState } from "../../shared/inbox";
import { inboxPR, inboxQueue } from "./inbox-fixture";
import { cachedRead, fakeApi, type ApiHandlers } from "./fixtures/fakeApi";
import { activity } from "./fixtures/activity";

test.describe("Personal PR inbox", () => {
  let browser: Browser;
  let page: Page;
  let api: ApiHandlers;
  let items: InboxPR[];
  let refreshError: string | undefined;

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
    page = await browser.newPage({ baseURL: "http://127.0.0.1:5173" });
    items = [inboxPR(1, "First PR"), inboxPR(2, "Second PR")];
    refreshError = undefined;
    const receipts = new Map<string, PersonalState>();
    api = await fakeApi(page, {
      "inbox.queue": () => ({ ...inboxQueue(items), error: refreshError }),
      "inbox.refresh": () => ({ ...inboxQueue(items), error: refreshError }),
      "inbox.triage": (input) => {
        const pr = items.find((entry) => entry.number === input.pr.number)!;
        const change = input.change;
        const previous = structuredClone(pr.personal);
        const token = crypto.randomUUID();
        if (change.action === "set") {
          pr.personal = change.personal;
          receipts.set(token, previous);
        }
        if (change.action === "undo") pr.personal = receipts.get(change.token)!;
        return { item: pr, undo: token, previous };
      },
      // Like the server, the next queue read reflects the acknowledgment.
      "inbox.acknowledgeChanges": (input) => {
        const pr = items.find((entry) => entry.number === input.pr.number)!;
        if (pr.activity) pr.activity = { ...pr.activity, viewerNewChanges: false };
      },
    });
  });

  test("Archive hides a PR until the Archived filter is selected", async () => {
    // Given the first PR's action menu
    await page.goto("/prs");
    await page.getByLabel("Actions for PR 1", { exact: true }).click();

    // When the reader archives it and selects Archived
    await page.getByRole("button", { name: "Archive", exact: true }).click();
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor({ state: "hidden" });
    await page.getByRole("link", { name: "Archived 1", exact: true }).click();

    // Then only the archived PR is listed
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR"]);
  });

  test("undo restores an archived PR", async () => {
    // Given an archived PR
    await page.goto("/prs");
    await page.getByLabel("Actions for PR 1", { exact: true }).click();
    await page.getByRole("button", { name: "Archive", exact: true }).click();
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor({ state: "hidden" });

    // When the reader undoes that action
    await page.getByRole("button", { name: "Undo", exact: true }).click();

    // Then the PR is visible again
    await expect(page.getByRole("link", { name: "First PR", exact: true })).toBeVisible();
  });

  test("snoozing with s focuses the next PR", async () => {
    // Given focus on the first PR
    await page.goto("/prs");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();

    // When the reader snoozes it
    await page.keyboard.press("s");

    // Then triage continues on the second PR
    await expect(page.getByRole("link", { name: "Second PR", exact: true })).toBeFocused();
  });

  test("u no longer marks the focused PR unread", async () => {
    // Given an outstanding review without unread replies
    await page.goto("/prs");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();

    // When the reader presses the removed shortcut
    await page.keyboard.press("u");

    // Then message unread state is unaffected
    await expect(page.locator(".unread-thread-trigger")).toHaveCount(0);
  });

  test("refreshes update badges without moving focused rows", async () => {
    // Given focus on the second PR
    await page.goto("/prs");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();
    await page.keyboard.press("j");

    // When it receives new activity during local polling
    items[1]!.unread = true;
    items[1]!.unreadThreads = 2;
    items[1]!.updatedAt = "2026-10-19T00:00:00Z";
    await page.getByRole("button", { name: "2 unread threads on PR 2", exact: true }).waitFor();

    // Then the rows retain their order during keyboard navigation
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR", "Second PR"]);
  });

  test("a failed refresh leaves cached PRs usable", async () => {
    // Given cached PRs already on screen
    await page.goto("/prs");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();

    // When a background refresh reports an outage
    refreshError = "GitHub unavailable";
    await activity(page, /Activity: .*attention/).waitFor();

    // Then the cached queue remains visible
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR", "Second PR"]);
  });
  test("S unsnoozes the focused PR", async () => {
    // Given a focused snoozed PR
    items[0]!.personal.snoozeUntil = Date.now() + 86_400_000;
    await page.goto("/prs?filter=snoozed");
    await expect(page.getByRole("link", { name: "First PR", exact: true })).toBeFocused();
    // When the reader toggles snooze off
    await page.keyboard.press("Shift+s");
    // Then it leaves the snoozed queue
    await expect(page.getByRole("link", { name: "Snoozed 0", exact: true })).toBeVisible();
  });

  test("A archives the focused PR", async () => {
    // Given focus on the first active PR
    await page.goto("/prs");
    await expect(page.getByRole("link", { name: "First PR", exact: true })).toBeFocused();
    // When the reader archives it
    await page.keyboard.press("Shift+a");
    // Then it joins the archived queue
    await expect(page.getByRole("link", { name: "Archived 1", exact: true })).toBeVisible();
  });

  test("a restores the focused archived PR", async () => {
    // Given a focused archived PR
    items[0]!.personal.archived = true;
    await page.goto("/prs?filter=archived");
    await expect(page.getByRole("link", { name: "First PR", exact: true })).toBeFocused();
    // When the reader restores it
    await page.keyboard.press("a");
    // Then it leaves the archived queue
    await expect(page.getByRole("link", { name: "Archived 0", exact: true })).toBeVisible();
  });

  test("archived PRs are excluded from the active inbox", async () => {
    // Given one archived PR and one active PR
    items[0]!.archivedAt = Date.now();
    items[0]!.state = "MERGED";

    // When the default inbox opens
    await page.goto("/prs");

    // Then only active work is listed
    await expect(page.locator(".pr-list .card-title")).toHaveText(["Second PR"]);
  });

  test("archived history can be searched using the existing PR filter", async () => {
    // Given two archived reviews in the local snapshot
    for (const pr of items) {
      pr.archivedAt = Date.now();
      pr.state = "MERGED";
    }
    await page.goto("/prs");

    // When the reader opens Archived and searches by title
    await page.getByRole("link", { name: "Archived 2", exact: true }).click();
    await page.getByLabel("Filter PRs").fill("Second");

    // Then the matching historical review remains available
    await expect(page.locator(".pr-list .card-title")).toHaveText(["Second PR"]);
  });

  test("Enter in the filter focuses the first matching PR", async () => {
    // Given a review queue filtered to the second PR
    await page.goto("/prs?view=requested");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();
    await page.getByLabel("Filter PRs").fill("Second");

    // When the reader presses Enter in the filter
    await page.getByLabel("Filter PRs").press("Enter");

    // Then focus moves to the first visible PR
    await expect(page.getByRole("link", { name: "Second PR", exact: true })).toBeFocused();
  });

  test("j continues row navigation after Enter in the filter", async () => {
    // Given a filtered review queue
    await page.goto("/prs?view=requested");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();
    await page.getByLabel("Filter PRs").fill("PR");

    // When the reader enters the results and moves down
    await page.getByLabel("Filter PRs").press("Enter");
    await page.keyboard.press("j");

    // Then the next matching PR has focus
    await expect(page.getByRole("link", { name: "Second PR", exact: true })).toBeFocused();
  });

  test("Enter keeps focus in the filter when no PRs match", async () => {
    // Given a review queue with no filter matches
    await page.goto("/prs?view=requested");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();
    await page.getByLabel("Filter PRs").fill("No matching PR");

    // When the reader presses Enter in the filter
    await page.getByLabel("Filter PRs").press("Enter");

    // Then the filter retains focus so the reader can change it
    await expect(page.getByLabel("Filter PRs")).toBeFocused();
  });

  test("All includes read history, snoozed PRs, and archives", async () => {
    // Given archived and snoozed PRs with no active Todo rows
    items[0].personal.archived = true;
    items[1].personal.snoozeUntil = Date.now() + 86_400_000;

    // When viewing All
    await page.goto("/prs?filter=all");

    // Then both saved PRs remain accessible
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR", "Second PR"]);
  });

  test("status counts span all authors and switching status picks a matching author", async () => {
    // Given one unread author's PR and another author's flagged PR
    items[0].author.login = "alice";
    items[0].unread = true;
    items[1].author.login = "bob";
    items[1].followUpCount = 1;
    await page.goto("/needs-review?author=alice");
    await expect(page.getByRole("link", { name: "Todo 2", exact: true })).toBeVisible();

    // When the primary status is changed to follow-ups
    await page.getByRole("link", { name: "Follow-ups 1", exact: true }).click();

    // Then the secondary author list contains only the matching author
    await expect(
      page.getByRole("navigation", { name: "Review authors" }).getByRole("link"),
    ).toHaveText(["All", /^bob /]);
  });

  test("an archive saves in the background while another PR remains usable", async () => {
    // Given an archive request held by the server
    const held = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const triage = api["inbox.triage"];
    api["inbox.triage"] = async (input) => {
      started.resolve();
      await held.promise;
      return triage(input);
    };
    await page.goto("/prs");
    await page.getByRole("link", { name: "First PR", exact: true }).focus();

    // When archiving before the response arrives
    await page.keyboard.press("a");
    await started.promise;

    // Then the next PR is immediately ready for triage
    await expect(page.getByRole("link", { name: "Second PR", exact: true })).toBeFocused();
    held.resolve();
  });

  test("failed archive restores the row and retries from a different filter", async () => {
    // Given an archive request that will fail after navigation
    const held = Promise.withResolvers<void>();
    let fail = true;
    const triage = api["inbox.triage"];
    api["inbox.triage"] = async (input) => {
      await held.promise;
      if (fail) throw new Error("Archive unavailable");
      return triage(input);
    };
    await page.goto("/prs");
    await page.getByRole("link", { name: "First PR", exact: true }).focus();

    // When archive fails while viewing All, then Retry succeeds
    await page.keyboard.press("a");
    await page.getByRole("link", { name: "All 2", exact: true }).click();
    held.resolve();
    await activity(page, /Activity: .*attention/).click();
    await page.getByRole("button", { name: "Retry", exact: true }).waitFor();
    await expect(page.getByRole("link", { name: "Todo 2", exact: true })).toBeVisible();
    fail = false;
    await page.getByRole("button", { name: "Retry", exact: true }).click();

    // Then the archive is retained after retry
    await expect(page.getByRole("link", { name: "Archived 1", exact: true })).toBeVisible();
  });

  test("archive then restore sends writes in order and retains the latest intent", async () => {
    // Given a held archive and an All view where the row remains accessible
    const held = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const writes: boolean[] = [];
    const triage = api["inbox.triage"];
    api["inbox.triage"] = async (input) => {
      if (input.change.action === "set") writes.push(input.change.personal.archived);
      started.resolve();
      if (writes.length === 1) await held.promise;
      return triage(input);
    };
    await page.goto("/prs?filter=all");
    await page.getByRole("link", { name: "First PR", exact: true }).focus();

    // When reversing the archive before its response
    await page.keyboard.press("a");
    await started.promise;
    await page.keyboard.press("a");
    await expect(page.getByRole("link", { name: "Archived 0", exact: true })).toBeVisible();
    held.resolve();

    // Then the server receives the archive followed by the latest restore
    await expect.poll(() => writes).toEqual([true, false]);
  });
  test("the archive toast disappears after five seconds", async () => {
    // Given an acknowledged archive action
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
  test("Needs Review sorts older snapshots oldest activity first regardless of follow-ups", async () => {
    // Given an older unread PR with follow-ups and a newer PR
    items[0].followUpCount = 1;
    items[0].unread = true;
    items[1].updatedAt = "2026-10-19T00:00:00Z";

    // When the review queue opens
    await page.goto("/needs-review");

    // Then missing creation dates fall back to oldest activity first
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR", "Second PR"]);
  });
  test("j keeps the complete final PR row in view", async () => {
    // Given a list longer than the viewport
    items = Array.from({ length: 12 }, (_, index) => inboxPR(index + 1, `PR ${index + 1}`));
    await page.setViewportSize({ width: 1200, height: 600 });
    await page.goto("/prs");
    await page.locator(".pr-list .card-title").first().focus();
    // And the Geist web font has loaded. Under load it can arrive after the j presses, and its
    // metrics move the rows by a pixel, leaving the last row 99.5% visible.
    await page.evaluate(() => document.fonts.ready);

    // When moving to the last PR with j
    for (let index = 1; index < items.length; index++) await page.keyboard.press("j");

    // Then the entire selected row is visible
    await expect(page.locator(".pr-card").last()).toBeInViewport({ ratio: 1 });
  });
  test("Needs Review remembers its filter, author, and search on return", async () => {
    // Given a selected author, status filter, and search
    items[0].author.login = "alice";
    items[1].author.login = "bob";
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

  test("explicit URL selections override remembered inbox filters", async () => {
    // Given a remembered All filter for Bob
    items[0].author.login = "alice";
    items[1].author.login = "bob";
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

  test("my approval uses a full-green check in the list", async () => {
    // Given my approval and another reviewer's approval while required reviews remain pending
    items[0].activity = {
      ...items[0].activity!,
      approvers: ["me", "other"],
      viewerHasApproved: true,
    };

    // When the PR list opens
    await page.goto("/prs");

    // Then my completed review uses the same full green as the PR header
    await expect(
      page
        .locator('[data-pr-id="example/repo/1"]')
        .getByRole("img", { name: "You approved this PR", exact: true }),
    ).toHaveCSS("color", "rgb(54, 208, 120)");
  });

  test("another reviewer's approval uses a blue check in the list", async () => {
    // Given another reviewer approved, but I have not
    items[0].activity = { ...items[0].activity!, approvers: ["other"], viewerHasApproved: false };

    // When the PR list opens
    await page.goto("/prs");

    // Then their approval uses the same blue as the PR header
    await expect(
      page
        .locator('[data-pr-id="example/repo/1"]')
        .getByRole("img", { name: "Approved by @other", exact: true }),
    ).toHaveCSS("color", "rgb(130, 180, 255)");
  });

  test("a list-row CI cross opens that PR's failed build links", async () => {
    // Given the first PR has a failing check
    items[0].activity = { ...items[0].activity!, checks: "Failing" };
    api["pr.failedChecks"] = (input) =>
      input.pr.number === 1
        ? [{ name: "CircleCI / tests", url: "https://ci.example/first-pr-tests" }]
        : [];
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

  test("a re-requested review returns to Todo on the next inbox poll", async () => {
    // Given an acknowledged archive whose saved state has reached the browser
    await page.goto("/needs-review?filter=todo");
    const saved = page.waitForResponse(
      async (response) =>
        response.url().includes("/api/trpc/inbox.queue") &&
        (await response.json()).result.data.items[0].personal.archived,
    );
    await page.getByRole("link", { name: "First PR", exact: true }).focus();
    await page.keyboard.press("a");
    await saved;
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor({ state: "hidden" });

    // When the server discovers a fresh request and clears the archive
    items[0].personal.archived = false;
    items[0].needsReview = true;
    items[0].activity!.reviewRequested = true;

    // Then polling returns the review without a manual refresh or navigation
    await expect(page.getByRole("link", { name: "First PR", exact: true })).toBeVisible();
  });

  test("pending re-reviews use an amber redo indicator in the list", async () => {
    // Given a fresh review request after my approval
    items[0].activity = {
      ...items[0].activity!,
      approvers: ["me"],
      viewerHasApproved: true,
      reviewRequested: true,
      viewerReReviewRequested: true,
    };

    // When the inbox opens
    await page.goto("/needs-review");

    // Then the pending request uses amber instead of the completed-review green
    await expect(
      page
        .locator('[data-pr-id="example/repo/1"]')
        .getByRole("img", { name: "Re-review requested", exact: true }),
    ).toHaveCSS("color", "rgb(240, 199, 122)");
  });

  test("the list labels a re-review request even when the overall PR decision is approved", async () => {
    // Given all approvals are satisfied but the author has asked me to look again
    items[0].activity = {
      ...items[0].activity!,
      reviewDecision: "APPROVED",
      approvers: ["me"],
      viewerHasApproved: true,
      reviewRequested: true,
      viewerReReviewRequested: true,
    };

    // When the inbox opens
    await page.goto("/needs-review");

    // Then the status text leads with the current request rather than the older approval
    await expect(
      page.locator('[data-pr-id="example/repo/1"] .inbox-badges > span').first(),
    ).toHaveText("Re-review requested · Approved by @me");
  });

  test("the inbox overview shares the PR's saved re-review status", async () => {
    // Given a cached re-review and metadata that can load without opening the diff
    items[0].activity = {
      ...items[0].activity!,
      approvers: ["me"],
      viewerHasApproved: true,
      reviewRequested: true,
      viewerReReviewRequested: true,
    };
    api["pr.metadata"] = () =>
      cachedRead({
        number: 1,
        title: "First PR",
        body: "",
        html_url: "",
        state: "open",
        draft: false,
        user: { login: "author" },
        head: { sha: "a".repeat(40), ref: "feature" },
        base: { sha: "b".repeat(40), ref: "main" },
      });
    await page.goto("/needs-review");

    // When opening the PR overview from its inbox row
    await page.getByLabel("Actions for PR 1", { exact: true }).click();
    await page.getByRole("button", { name: "PR overview", exact: true }).click();

    // Then it uses the same pending re-review message as the full PR page
    await expect(page.getByRole("dialog").locator(".pr-rereview-notice")).toHaveText(
      "↻ Re-review requested · you previously approved",
    );
  });

  test("approval tooltips in the list name the reviewer and my requested changes", async () => {
    // Given another person's approval and my current requested changes
    items[0].activity = {
      ...items[0].activity!,
      reviewDecision: "CHANGES_REQUESTED",
      approvers: ["haislip"],
      changeRequesters: ["me"],
      viewerRequestedChanges: true,
    };

    // When opening the PR inbox
    await page.goto("/needs-review");

    // Then the list gives the same specific explanation as the PR header
    await expect(
      page
        .locator('[data-pr-id="example/repo/1"]')
        .getByRole("img", { name: "Approved by @haislip", exact: true }),
    ).toHaveAttribute("title", "Approved by @haislip · You requested changes");
  });

  test("new changes alone return a previously approved PR to Todo", async () => {
    // Given no outstanding request, messages, or follow-ups
    items[0].needsReview = false;
    items[0].activity = {
      ...items[0].activity!,
      approvers: ["me"],
      viewerHasApproved: true,
      viewerNewChanges: true,
      newChangesVersion: 1,
      previousReviewState: "APPROVED",
    };

    // When Needs Review opens
    await page.goto("/needs-review");

    // Then the Todo row explains the new work while retaining my approval
    await expect(
      page.locator('[data-pr-id="example/repo/1"] .inbox-badges > span').first(),
    ).toHaveText("New changes · you previously approved · Approved by @me");
  });

  test("acknowledged new changes stay out of Todo after the inbox reloads", async () => {
    // Given new changes as the PR's only Todo reason
    items[0].needsReview = false;
    items[0].activity = {
      ...items[0].activity!,
      viewerNewChanges: true,
      newChangesVersion: 1,
      previousReviewState: "APPROVED",
    };
    api["pr.metadata"] = () =>
      cachedRead({
        number: 1,
        title: "First PR",
        body: "",
        html_url: "",
        state: "open",
        draft: false,
        user: { login: "author" },
        head: { sha: "a".repeat(40), ref: "feature" },
        base: { sha: "b".repeat(40), ref: "main" },
      });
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
      response.url().includes("/api/trpc/inbox.queue"),
    );
    await page.keyboard.press("Escape");
    await refreshed;

    // Then the reloaded queue keeps the acknowledged PR out of Todo
    await expect(page.locator('[data-pr-id="example/repo/1"]')).toHaveCount(0);
  });

  test("Needs Review lists PRs oldest opened first regardless of recent activity", async () => {
    // Given a newer PR before an older PR in the server snapshot
    items[0].createdAt = "2026-10-15T00:00:00Z";
    items[1].createdAt = "2026-10-01T00:00:00Z";
    // And the oldest PR also has the most recent activity
    items[1].updatedAt = "2026-10-19T00:00:00Z";

    // When the review queue opens
    await page.goto("/needs-review?author=all");

    // Then opening dates, not snapshot order or activity dates, determine review order
    await expect(page.locator(".pr-list .card-title")).toHaveText(["Second PR", "First PR"]);
  });

  test("My PRs lists PRs with the same opening date in a stable order", async () => {
    // Given equal opening dates and reverse snapshot order
    for (const pr of items) pr.createdAt = "2026-10-01T00:00:00Z";
    items.reverse();
    // And different activity dates that must not break the tie
    items[1].updatedAt = "2026-10-19T00:00:00Z";

    // When My PRs opens
    await page.goto("/prs");

    // Then the PR identity breaks ties consistently
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR", "Second PR"]);
  });

  test("My PRs lists PRs newest opened first regardless of recent activity", async () => {
    // Given an older PR before a newer PR in the server snapshot
    items[0].createdAt = "2026-10-01T00:00:00Z";
    items[1].createdAt = "2026-10-15T00:00:00Z";
    // And the oldest PR has the most recent activity
    items[0].updatedAt = "2026-10-19T00:00:00Z";

    // When My PRs opens
    await page.goto("/prs");

    // Then the newest work appears first rather than the most recently updated work
    await expect(page.locator(".pr-list .card-title")).toHaveText(["Second PR", "First PR"]);
  });

  test("My PRs sorts older snapshots newest activity first", async () => {
    // Given PRs without opening dates and newer activity on the second PR
    items[1].updatedAt = "2026-10-19T00:00:00Z";

    // When My PRs opens
    await page.goto("/prs");

    // Then missing creation dates fall back to newest activity first
    await expect(page.locator(".pr-list .card-title")).toHaveText(["Second PR", "First PR"]);
  });

  test("switching to Needs Review sets its window title", async () => {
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

  test("switching to My PRs sets its window title", async () => {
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
  test("returning focus reads the local queue without forcing GitHub refresh", async () => {
    // Given an already loaded dashboard
    await page.goto("/prs");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();
    const reads: string[] = [];
    api["inbox.queue"] = () => {
      reads.push("queue");
      return inboxQueue(items);
    };
    api["inbox.refresh"] = () => {
      reads.push("refresh");
      return inboxQueue(items);
    };
    // When focus repeatedly returns to the tab
    await page.evaluate(() => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("focus"));
    });
    await expect.poll(() => reads.length).toBeGreaterThanOrEqual(2);
    // Then focus uses local reads instead of bypassing the backend refresh deadline
    expect(reads.every((read) => read === "queue")).toEqual(true);
  });

  test("Waiting lists author handoffs separately from Todo", async () => {
    // Given a reviewed PR handed back to its author
    items[0].needsReview = false;
    items[0].waitingOnAuthor = true;
    items[0].waitingSince = new Date(Date.now() - 3 * 86_400_000).toISOString();
    await page.goto("/needs-review?author=all");
    // When the reader selects Waiting
    await page.getByRole("link", { name: "Waiting 1", exact: true }).click();
    // Then only the author's outstanding work is listed
    await expect(page.locator(".pr-list .card-title")).toHaveText(["First PR"]);
  });

  test("Waiting shows the age of my review rather than recent PR activity", async () => {
    // Given an older handoff on a recently updated PR
    items[0].needsReview = false;
    items[0].waitingOnAuthor = true;
    items[0].waitingSince = new Date(Date.now() - 3 * 86_400_000).toISOString();
    items[0].updatedAt = new Date().toISOString();
    // When the Waiting filter opens
    await page.goto("/needs-review?filter=waiting");
    // Then incidental PR updates do not hide the stalled handoff
    await expect(
      page.locator('[data-pr-id="example/repo/1"] .inbox-badges > span').first(),
    ).toHaveText("Waiting on author · reviewed 3d ago");
  });

  test("unread replies can put a Waiting PR in Todo without ending the handoff", async () => {
    // Given a waiting PR with a new reply in my conversation
    items[0].needsReview = false;
    items[0].waitingOnAuthor = true;
    items[0].unread = true;
    await page.goto("/needs-review?filter=waiting");
    // When the reader checks Todo
    await page.getByRole("link", { name: "Todo 2", exact: true }).click();
    // Then the reply needs attention while the author still owns the code changes
    await expect(
      page.locator('[data-pr-id="example/repo/1"] .inbox-badges > span').first(),
    ).toHaveText("Waiting on author");
  });

  test("a fresh review request moves a waiting PR back to Todo on polling", async () => {
    // Given an author handoff displayed in Waiting
    items[0].needsReview = false;
    items[0].waitingOnAuthor = true;
    await page.goto("/needs-review?filter=waiting");
    await page.getByRole("link", { name: "First PR", exact: true }).waitFor();
    // When the server observes a re-review request without new code
    items[0].waitingOnAuthor = false;
    items[0].needsReview = true;
    items[0].activity!.reviewRequested = true;
    await page.getByRole("link", { name: "Waiting 0", exact: true }).waitFor();
    await page.getByRole("link", { name: "Todo 2", exact: true }).click();
    // Then the PR is ready for another review without a page reload
    await expect(page.getByRole("link", { name: "First PR", exact: true })).toBeVisible();
  });

  test("snoozed and archived handoffs are excluded from Waiting", async () => {
    // Given two author handoffs hidden by personal choices
    for (const pr of items) {
      pr.needsReview = false;
      pr.waitingOnAuthor = true;
    }
    // And one PR is snoozed while the other is archived
    items[0].personal.snoozeUntil = Date.now() + 86_400_000;
    items[1].personal.archived = true;
    // When the Waiting filter opens
    await page.goto("/needs-review?filter=waiting");
    // Then neither handoff overrides those choices
    await expect(page.locator(".pr-list .card-title")).toHaveCount(0);
  });

  test("the status filters fit narrow screens with the new Waiting tab", async () => {
    // Given a phone-width viewport
    await page.setViewportSize({ width: 390, height: 900 });
    // When the PR inbox opens
    await page.goto("/needs-review");
    // Then the entire status selector remains reachable without horizontal clipping
    await expect(page.getByRole("navigation", { name: "Inbox filters" })).toBeInViewport({
      ratio: 1,
    });
  });

  test("the inbox statuses omit the redundant Unread filter", async () => {
    // Given a populated PR inbox
    // When the dashboard opens
    await page.goto("/needs-review");
    // Then unread discussion is not presented as a separate work queue
    await expect(
      page.getByRole("navigation", { name: "Inbox filters" }).getByRole("link"),
    ).toHaveText(["Todo 2", "Waiting 0", "Follow-ups 0", "Snoozed 0", "Archived 0", "All 2"]);
  });

  test("old Unread links fall back to Todo", async () => {
    // Given a bookmarked link to the removed filter
    // When the reader opens it
    await page.goto("/needs-review?filter=unread");
    // Then the default work queue is selected instead of an empty or hidden filter
    await expect(page.locator(".inbox-filters .active")).toHaveText("Todo 2");
  });

  test("remembered Unread selections fall back to Todo", async () => {
    // Given an old browser preference for the removed filter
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

  test("unread discussion still appears in Todo with its thread badge", async () => {
    // Given a PR whose only work is an unread reply
    items[0].needsReview = false;
    items[0].unread = true;
    items[0].unreadThreads = 1;
    // When the default review queue opens
    await page.goto("/needs-review");
    // Then removing the filter does not remove the row or its conversation shortcut
    await expect(
      page.getByRole("button", { name: "1 unread threads on PR 1", exact: true }),
    ).toBeVisible();
  });
});
