import type { Page } from "@playwright/test";
import { parsePatch } from "../../../src/client/viewer/patches";
import { identifyHunks } from "../../../src/shared/diffs/hunkIdentity";
import type { FileChange } from "../../fakes/FakeWorkingCopyProvider";
import { failRequests, holdRequests, recordRequests } from "../support/requests";
import { expect, test, type Biff } from "../support/server";

test.describe("Historical diff", () => {
  test.use({ viewport: { width: 1600, height: 1000 }, reducedMotion: "reduce" });

  test("Historical opens the old file hunks", async ({ page, biff }) => {
    // Given a current hunk introduced after my review
    await reviewThenPush(page, biff);
    // When I open Historical
    await page.getByRole("button", { name: "Historical (1)", exact: true }).click();
    // Then the reference shows the old comparison's code
    await expect(historicalDeletions(page)).toHaveText("previous");
  });

  test("closing Historical preserves the current cursor", async ({ page, biff }) => {
    // Given old hunks open beside the current diff
    await reviewThenPush(page, biff);
    await page.getByRole("button", { name: "Historical (1)", exact: true }).click();
    await page.getByRole("complementary", { name: "Historical hunks", exact: true }).waitFor();
    // When the reference is closed
    await page.getByRole("button", { name: "Close historical diff", exact: true }).click();
    // Then the main cursor remains on current code
    await expect(page.locator("[data-biff-focused]")).toHaveText("current");
  });

  test("a held history load does not block file navigation", async ({ page, biff }) => {
    // Given a history request held on its way to the server
    await reviewThenPush(page, biff);
    await holdRequests(page, "review.historicalHunks");
    await page.getByRole("button", { name: "Historical (1)", exact: true }).click();
    // When I navigate in the current diff
    await page.keyboard.press("l");
    // Then the next file is usable before history finishes
    await expect(page.locator("[data-biff-focused]")).toHaveText("second");
  });

  test("historical hunks stay pinned while the main pane changes files", async ({ page, biff }) => {
    // Given historical hunks open for example.ts
    await reviewThenPush(page, biff);
    await page.getByRole("button", { name: "Historical (1)", exact: true }).click();
    await page.getByRole("complementary", { name: "Historical hunks", exact: true }).waitFor();
    // When the main pane moves to second.ts
    await page.keyboard.press("l");
    await page.getByLabel("Current file").filter({ hasText: "second.ts" }).waitFor();
    // Then the reference still shows example.ts's historical code
    await expect(historicalDeletions(page)).toHaveText("previous");
  });

  test("checking a new hunk preserves its gutter accent", async ({ page, biff }) => {
    // Given an accented current hunk
    await reviewThenPush(page, biff);
    const gutter = page
      .getByRole("main", { name: "Diff reading surface", exact: true })
      .locator('[data-column-number="1"][data-line-type="change-addition"]');
    await expect(gutter).toHaveCSS("box-shadow", "rgb(197, 153, 232) 3px 0px 0px 0px inset");
    // When I mark the file reviewed
    await page.getByLabel("File reviewed", { exact: true }).click();
    // Then historical information remains independent of progress
    await expect(gutter).toHaveCSS("box-shadow", "rgb(197, 153, 232) 3px 0px 0px 0px inset");
  });

  test("retained hunks are available without submitted review evidence", async ({ page, biff }) => {
    // Given hunks I encountered at the first head, but no submitted review
    await createPullRequest(biff, previous);
    await seeEveryHunk(biff);
    await push(biff, current);
    await openReview(page);
    // When Historical is opened
    await page.getByRole("button", { name: "Historical (1)", exact: true }).click();
    // Then the retained code is still readable
    await expect(historicalDeletions(page)).toHaveText("previous");
  });

  test("an empty current diff has no file-specific Historical action", async ({ page, biff }) => {
    // Given my review, and then a push that removed every change
    await createPullRequest(biff, previous);
    await submitReview(biff);
    await push(biff, {});
    // When the empty comparison is opened
    await page.goto("/pr/example/repo/1");
    await page.getByRole("heading", { name: "No changes", exact: true }).waitFor();
    // Then there is no Historical action without a current file
    await expect(page.getByRole("button", { name: /^Historical/ })).toHaveCount(0);
  });

  test("retained historical text renders after the base changes", async ({ page, biff }) => {
    // Given my review of a comparison with a different base
    await createPullRequest(biff, previous, "d".repeat(40));
    await submitReview(biff);
    // And the PR moved to a newer base before the push
    await biff.fakes.pullRequests.update.mutate({ alias, base: "b".repeat(40) });
    await push(biff, current);
    await openReview(page);
    // When Historical is opened
    await page.getByRole("button", { name: "Historical (1)", exact: true }).click();
    // Then the retained source is still available
    await expect(historicalDeletions(page)).toHaveText("previous");
  });

  test("Escape closes Historical while reading the current diff", async ({ page, biff }) => {
    // Given old hunks open while focus remains in the current diff
    await reviewThenPush(page, biff);
    await page.getByRole("button", { name: "Historical (1)", exact: true }).click();
    await page.getByRole("complementary", { name: "Historical hunks", exact: true }).waitFor();
    // When I dismiss the reference with the keyboard
    await page.keyboard.press("Escape");
    // Then the historical split closes
    await expect(
      page.getByRole("complementary", { name: "Historical diff", exact: true }),
    ).toBeHidden();
  });

  test("Escape closes Historical while reading the historical hunks", async ({ page, biff }) => {
    // Given keyboard focus inside the historical reference
    await reviewThenPush(page, biff);
    await page.getByRole("button", { name: "Historical (1)", exact: true }).click();
    await historicalDeletions(page).click();
    // When I dismiss the reference with the keyboard
    await page.keyboard.press("Escape");
    // Then the historical split closes without needing focus in the current diff
    await expect(
      page.getByRole("complementary", { name: "Historical diff", exact: true }),
    ).toBeHidden();
  });

  test("a just-submitted comparison hides the Historical button", async ({ page, biff }) => {
    // Given my review of the current comparison, so every submitted hunk is still current
    await createPullRequest(biff, current);
    await submitReview(biff);
    // When the current comparison is opened
    await openReview(page);
    // Then no Historical action is offered for current hunks
    await expect(page.getByRole("button", { name: /^Historical/ })).toHaveCount(0);
  });

  test("a just-submitted comparison does not duplicate current code in Historical", async ({
    page,
    biff,
  }) => {
    // Given my earlier review, a push, and then my review of the current comparison too
    await createPullRequest(biff, previous);
    await submitReview(biff);
    await push(biff, current);
    await submitReview(biff);
    await openReview(page);
    // When the reference is opened
    await page.getByRole("button", { name: "Historical (1)", exact: true }).click();
    // Then it shows only the older code, never the current hunks I just reviewed
    await expect(historicalDeletions(page)).toHaveText(["previous"]);
  });

  test("opening Historical selects the old hunk nearest the current line", async ({
    page,
    biff,
  }) => {
    // Given current and old hunks at widely separated source lines
    await distantHunks(page, biff);
    await page.keyboard.press("n");
    await page.locator("[data-biff-focused]").filter({ hasText: "currentFar" }).waitFor();
    // When opening history from the distant current hunk
    await page.getByRole("button", { name: "Historical (2)", exact: true }).click();
    // Then the reference opens at the nearest old hunk, pinned to the current line it became
    await expect(page.locator("[data-biff-pinned]")).toHaveText("currentFar");
  });

  test("clicking an old hunk selects the nearest current hunk", async ({ page, biff }) => {
    // Given history opened from the first current hunk
    await distantHunks(page, biff);
    await page.getByRole("button", { name: "Historical (2)", exact: true }).click();
    // When the distant old hunk is clicked
    await historicalDeletions(page).filter({ hasText: "previousFar" }).click();
    // Then the main pane selects the nearby current hunk
    await expect(page.locator("[data-biff-focused]")).toHaveText("currentFar");
  });

  test("clicking pinned history returns to its file after main-pane navigation", async ({
    page,
    biff,
  }) => {
    // Given pinned history for example.ts while the main pane is on second.ts
    await reviewThenPush(page, biff);
    await page.getByRole("button", { name: "Historical (1)", exact: true }).click();
    await page.getByRole("complementary", { name: "Historical hunks", exact: true }).waitFor();
    await page.keyboard.press("l");
    await page.locator("[data-biff-focused]").filter({ hasText: "second" }).waitFor();
    // When the old example.ts hunk is clicked
    await historicalDeletions(page).click();
    // Then the main pane returns to example.ts's nearest current hunk
    await expect(page.locator("[data-biff-focused]")).toHaveText("current");
  });

  test("H opens the current file's historical hunks", async ({ page, biff }) => {
    // Given a current file with historical hunks
    await reviewThenPush(page, biff);
    await page.getByRole("button", { name: "Historical (1)", exact: true }).waitFor();
    // When Shift+H is pressed
    await page.keyboard.press("Shift+H");
    // Then history opens instead of marking the file reviewed and navigating backward
    await expect(historicalDeletions(page)).toHaveText("previous");
  });

  test("overlapping hunk versions can be paged backward", async ({ page, biff }) => {
    // Given an edit I saw in the same source range, before the version I reviewed
    await createPullRequest(biff, older);
    await seeEveryHunk(biff);
    await push(biff, previous);
    await submitReview(biff);
    await push(biff, current);
    await openReview(page);
    await page.getByRole("button", { name: "Historical (2)", exact: true }).click();
    // When paging to the previous observed version
    await page.getByRole("button", { name: "Previous historical version", exact: true }).click();
    // Then the same group's earlier hunk is displayed
    await expect(historicalDeletions(page)).toHaveText("older");
  });

  test("version arrows return to the latest historical edit", async ({ page, biff }) => {
    // Given a group with two versions I saw, displaying the older one
    await createPullRequest(biff, older);
    await seeEveryHunk(biff);
    await push(biff, previous);
    await submitReview(biff);
    await push(biff, current);
    await openReview(page);
    await page.getByRole("button", { name: "Historical (2)", exact: true }).click();
    await page.getByRole("button", { name: "Previous historical version", exact: true }).click();
    // When paging forward
    await page.getByRole("button", { name: "Next historical version", exact: true }).click();
    // Then the newest historical edit is restored
    await expect(historicalDeletions(page)).toHaveText("previous");
  });

  test("all historical groups render in source-line order", async ({ page, biff }) => {
    // Given two historical regions far apart in the file
    await distantHunks(page, biff);
    // When opening the historical pane
    await page.getByRole("button", { name: "Historical (2)", exact: true }).click();
    // Then both regions appear together in source order
    await expect(historicalDeletions(page)).toHaveText(["previous", "previousFar"]);
  });

  test("paging one group preserves the other group's version", async ({ page, biff }) => {
    // Given two historical regions, each with an older version from an earlier head
    await createPullRequest(biff, { "example.ts": distant("older", "olderFar", "beforeFar") });
    await seeEveryHunk(biff);
    await push(biff, { "example.ts": distant("previous", "previousFar", "beforeFar") });
    await submitReview(biff);
    await push(biff, { "example.ts": distant("current", "beforeFar", "currentFar") });
    await openReview(page);
    await page.getByRole("button", { name: "Historical (4)", exact: true }).click();
    await page
      .getByRole("region", { name: "Group 2", exact: true })
      .getByRole("button", { name: "Previous historical version", exact: true })
      .click();
    // When paging the first group backward and forward
    const first = page.getByRole("region", { name: "Group 1", exact: true });
    await first.getByRole("button", { name: "Previous historical version", exact: true }).click();
    await first.getByRole("button", { name: "Next historical version", exact: true }).click();
    // Then the second group keeps its selected older version
    await expect(historicalDeletions(page)).toHaveText(["previous", "olderFar"]);
  });

  test("Historical diffs the old hunk against the current code", async ({ page, biff }) => {
    // Given the hunk I reviewed, before a push changed it
    await reviewThenPush(page, biff);
    // When I open Historical
    await page.getByRole("button", { name: "Historical (1)", exact: true }).click();
    // Then the reference adds the current line in place of the old one
    await expect(historicalAdditions(page)).toHaveText("current");
  });

  test("an old hunk whose code was removed shows as it was", async ({ page, biff }) => {
    // Given my review of changes at lines 1 and 980
    await createPullRequest(biff, {
      "example.ts": distant("previous", "previousFar", "beforeFar"),
    });
    await submitReview(biff);
    // And a push that reverted line 1 and moved the far change to line 1000
    await push(biff, { "example.ts": distant("before", "beforeFar", "currentFar") });
    await page.goto("/pr/example/repo/1");
    await expect(page.locator("[data-biff-focused]")).toHaveText("currentFar");
    // When I open Historical
    await page.getByRole("button", { name: "Historical (2)", exact: true }).click();
    // Then the reverted hunk shows its old added line, with no current code to compare
    await expect(
      page
        .getByRole("region", { name: "Group 1", exact: true })
        .locator('[data-line-type="change-addition"][data-line]'),
    ).toHaveText("previous");
  });

  test("the approved value stays struck out when I move off the edited line", async ({
    page,
    biff,
  }) => {
    // Given I approved three retries
    await createPullRequest(biff, { "example.ts": change("retries: 3,\ntimeout: 10,") });
    await approveFirstHunk(biff);
    // And a push raised the limit
    await push(biff, { "example.ts": change("retries: 5,\ntimeout: 10,\nbackoff: true,") });
    await page.goto("/pr/example/repo/1");
    const strike = page.locator('[data-approved-text="3"]');
    await strike.waitFor({ state: "attached" });
    // When I read the next line
    await page.keyboard.press("j");
    await expect(page.locator("[data-biff-focused]")).toHaveText("timeout: 10,");
    // Then the old value remains visible with a strike
    expect(
      await strike.evaluate((node) => getComputedStyle(node, "::before").textDecorationLine),
    ).toEqual("line-through");
  });

  test("selecting code excludes the struck text", async ({ page, biff }) => {
    // Given I approved a guard
    await createPullRequest(biff, { "example.ts": change("if (!valid) return;") });
    await approveFirstHunk(biff);
    // And the author removed the negation
    await push(biff, { "example.ts": change("if (valid) return;") });
    await page.goto("/pr/example/repo/1");
    await page.locator('[data-approved-text="!"]').waitFor({ state: "attached" });
    // When I select the whole line
    const selection = await page.locator("[data-biff-focused]").evaluate((row) => {
      const range = document.createRange();
      range.selectNodeContents(row);
      window.getSelection()!.addRange(range);
      return window.getSelection()!.toString().trim();
    });
    // Then the selection contains only the current code
    expect(selection).toEqual("if (valid) return;");
  });

  test("approving a file hides its inline comparison before the save completes", async ({
    page,
    biff,
  }) => {
    // Given I approved three retries
    await createPullRequest(biff, { "example.ts": change("retries: 3,") });
    await approveFirstHunk(biff);
    // And the limit changed
    await push(biff, { "example.ts": change("retries: 5,") });
    await page.goto("/pr/example/repo/1");
    const strike = page.locator("[data-approved-text]");
    await strike.waitFor({ state: "attached" });
    // And approval saves are slow
    const held = await holdRequests(page, "review.saveApprovals");
    // When I approve the file
    await page.getByLabel("File reviewed", { exact: true }).click();
    await held.waitForHeld(1);
    // Then the old value is gone immediately
    await expect(strike).toHaveCount(0);
    await held.release();
  });

  test("I can open the next file while the approval comparison loads", async ({ page, biff }) => {
    // Given a previously approved change
    await createPullRequest(biff, { "example.ts": change("retries: 3,") });
    await approveFirstHunk(biff);
    // And the updated file is waiting for its predecessor
    await push(biff, { "example.ts": change("retries: 5,"), "second.ts": change("second") });
    const held = await holdRequests(page, "review.approvedPredecessors");
    await page.goto("/pr/example/repo/1");
    await held.waitForHeld(1);
    await expect(page.locator("[data-biff-focused]")).toHaveText("retries: 5,");
    // When I leave without waiting
    await page.keyboard.press("l");
    // Then the second file takes focus
    await expect(page.locator("[data-biff-focused]")).toHaveText("second");
  });

  test("scrolling away and back restores the inline edit on the mounted row", async ({
    page,
    biff,
  }) => {
    // Given I approved a change at the start of a long file
    await createPullRequest(biff, {
      "example.ts": distant("retries: 3,", "beforeFar", "beforeFar"),
    });
    await approveFirstHunk(biff);
    // And I expand the whole file after a push
    await push(biff, { "example.ts": distant("retries: 5,", "beforeFar", "beforeFar") });
    await page.goto("/pr/example/repo/1");
    const strike = page.locator("[data-approved-text]");
    await strike.waitFor({ state: "attached" });
    await page.keyboard.press("u");
    const viewport = page.getByLabel("Diff reading surface", { exact: true });
    await page.locator('[data-line="6"]').waitFor();
    // When Pierre replaces the first window of rows and then remounts it
    await viewport.evaluate((node) => {
      node.scrollTop = node.scrollHeight;
    });
    await strike.waitFor({ state: "detached" });
    await viewport.evaluate((node) => {
      node.scrollTop = 0;
    });
    // Then the current character is highlighted exactly once
    await expect
      .poll(() =>
        page.evaluate(() =>
          Array.from(CSS.highlights.get("biff-approval") ?? [], (range) => range.toString()),
        ),
      )
      .toEqual(["5"]);
  });

  test("retrying a failed approval hides the restored comparison", async ({ page, biff }) => {
    // Given an approved value changed
    await createPullRequest(biff, { "example.ts": change("retries: 3,") });
    await approveFirstHunk(biff);
    await push(biff, { "example.ts": change("retries: 5,") });
    await page.goto("/pr/example/repo/1");
    const strike = page.locator('[data-approved-text="3"]');
    await strike.waitFor({ state: "attached" });
    // And the failed approval rolls back
    const failing = await failRequests(page, "review.saveApprovals", "Progress unavailable");
    await page.getByLabel("File reviewed", { exact: true }).click();
    await page
      .getByRole("button", { name: /Activity: .*attention/ })
      .first()
      .click();
    await strike.waitFor({ state: "attached" });
    await failing.stop();
    // When I retry the original approval
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    // Then the comparison disappears
    await expect(strike).toHaveCount(0);
  });

  test("a new row gets extra emphasis without brightening approved neighbours", async ({
    page,
    biff,
  }) => {
    // Given two approved lines
    await createPullRequest(biff, { "example.ts": change("start();\nfinish();") });
    await approveFirstHunk(biff);
    // When I open a push that adds a guard
    await push(biff, { "example.ts": change("start();\nif (!valid) return;\nfinish();") });
    await page.goto("/pr/example/repo/1");
    // Then only the guard is marked new
    await expect(page.locator("[data-added-since-approval]")).toHaveText(["if (!valid) return;"]);
  });

  test("reverting to an approved retry limit leaves only the timeout struck out", async ({
    page,
    biff,
  }) => {
    // Given I approved three retries
    const before = "old limit\nkeep();\nold timeout\n";
    await createPullRequest(biff, {
      "example.ts": { before, after: "retries: 3,\nkeep();\nold timeout\n" },
    });
    await approveFirstHunk(biff);
    // And I approved five retries and a timeout
    await push(biff, { "example.ts": { before, after: "retries: 5,\nkeep();\ntimeout: 8,\n" } });
    await page.goto("/pr/example/repo/1");
    await page.locator('[data-approved-text="3"]').waitFor({ state: "attached" });
    await page.getByLabel("File reviewed", { exact: true }).click();
    await expect.poll(() => biff.api.review.approvals.query({ review: pr })).toHaveLength(3);
    // When the author restores three retries and raises the timeout
    await push(biff, { "example.ts": { before, after: "retries: 3,\nkeep();\ntimeout: 9,\n" } });
    await page.reload();
    await page.locator('[data-approved-text="8"]').waitFor({ state: "attached" });
    // Then only the previous timeout has a strike
    await expect(page.locator("[data-approved-text]")).toHaveCount(1);
  });

  test("a reworded comment strikes the old words without interleaving letters", async ({
    page,
    biff,
  }) => {
    // Given I approved the original comment
    await createPullRequest(biff, {
      "example.ts": change("// Repaint the window it already mounted."),
    });
    await approveFirstHunk(biff);
    // When I open the revised comment
    await push(biff, { "example.ts": change("// Update the mounted rows.") });
    await page.goto("/pr/example/repo/1");
    // Then I can read the previous wording in two pieces
    await expect
      .poll(() =>
        page
          .locator("[data-approved-text]")
          .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-approved-text"))),
      )
      .toEqual(["Repaint", "window it already "]);
  });

  test("an approved GraphQL description keeps its strikes after a rebase", async ({
    page,
    biff,
  }) => {
    // Given I approved an input in a new schema file
    const path = "schema/books.graphql";
    const before =
      'input BookSearchFilter {\n  " Omit for every book title listed in the catalogs "\n  book: ID\n}\n';
    await createPullRequest(biff, { [path]: { after: before } });
    await approveFirstHunk(biff);
    // And the author rebased and rewrote the description
    await biff.fakes.pullRequests.update.mutate({ alias, base: "d".repeat(40) });
    const after = before.replace(
      "for every book title listed in",
      "it to get every book title with an active listing in any of",
    );
    await push(biff, { [path]: { after } });
    // When I open the rebased PR
    await page.goto("/pr/example/repo/1");
    // Then both deleted words appear on the description row
    await expect
      .poll(() =>
        page
          .locator('[data-line="2"] [data-approved-text]')
          .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-approved-text"))),
      )
      .toEqual(["for", "listed"]);
  });

  test("a rewritten Markdown phrase highlights the words on both sides of a wrap", async ({
    page,
    biff,
  }) => {
    // Given I approved an entire paragraph
    await createPullRequest(biff, {
      "guide.md": { after: "Each option includes a small slab in the price of the kitchen.\n" },
    });
    await approveFirstHunk(biff);
    // And the new phrase wraps onto an indented line
    await push(biff, {
      "guide.md": {
        after: "Each option includes a large\n  white slab in the price of the kitchen.\n",
      },
    });
    // When I open the updated document
    await page.goto("/pr/example/repo/1");
    // Then rewrapping the rest of the sentence adds no highlights
    await expect
      .poll(() =>
        page.evaluate(() =>
          Array.from(CSS.highlights.get("biff-approval") ?? [], (range) => range.toString()),
        ),
      )
      .toEqual(["large", "white"]);
  });

  test("a comment edited after a rebase still shows the wording I approved", async ({
    page,
    biff,
  }) => {
    // Given I approved a function and its documentation
    const approved = change(
      "/**\n * Exported so callers can read the settings, which only the editor loads automatically.\n */\nexport function readSettings() {}",
    );
    await createPullRequest(biff, { "settings.ts": approved });
    await approveFirstHunk(biff);
    // And Biff saw the same change after the author rebased
    await biff.fakes.pullRequests.update.mutate({ alias, base: "d".repeat(40) });
    await push(biff, { "settings.ts": approved });
    // When the author clarifies the reason for exporting the function
    await push(biff, {
      "settings.ts": change(
        "/**\n * Exported so callers can read the settings, since scripts don't load them automatically.\n */\nexport function readSettings() {}",
      ),
    });
    await page.goto("/pr/example/repo/1");
    // Then the viewer strikes out the original explanation
    const original = page.getByLabel("Previously approved: which only the editor loads", {
      exact: true,
    });
    await expect(original).toHaveCSS("text-decoration-line", "line-through", { pseudo: "before" });
  });

  test("a file with no approvals shows what changed since I read it", async ({ page, biff }) => {
    // Given I read a type in a new file without approving it
    const after = "export type ConfigRuleInputs = {\n  groupsWithStep: string[];\n};\n";
    await createPullRequest(biff, { "configRules.ts": { after } });
    await seeEveryHunk(biff);
    // When the author renames a field and I reopen the PR
    await push(biff, { "configRules.ts": { after: after.replace("WithStep", "ToDecide") } });
    await page.goto("/pr/example/repo/1");
    // Then the viewer strikes out the removed text and labels it as previously seen
    await expect(page.getByLabel("Previously seen: With", { exact: true })).toHaveCSS(
      "text-decoration-line",
      "line-through",
      { pseudo: "before" },
    );
  });

  test("approving an insertion clears the hint about the version I saw", async ({ page, biff }) => {
    // Given I read a setting and the author added a digit
    await createPullRequest(biff, { "example.ts": change("timeout: 5,") });
    await seeEveryHunk(biff);
    await push(biff, { "example.ts": change("timeout: 50,") });
    await page.goto("/pr/example/repo/1");
    const hint = page.getByTitle("Changed since you saw this hunk");
    await hint.waitFor();
    // When I approve the new value
    await page.getByLabel("File reviewed", { exact: true }).click();
    // Then the viewer removes the comparison hint
    await expect(hint).toHaveCount(0);
  });

  test("the viewer requests one comparison when history arrives after approvals", async ({
    page,
    biff,
  }) => {
    // Given I approved one value and read a later version
    await createPullRequest(biff, { "example.ts": change("retries: 3,") });
    await approveFirstHunk(biff);
    await push(biff, { "example.ts": change("retries: 4,") });
    await seeEveryHunk(biff);
    // And history loads slowly on the next push
    await push(biff, { "example.ts": change("retries: 5,") });
    const history = await holdRequests(page, "review.seenHunks");
    const comparisons = recordRequests(page, "review.approvedPredecessors");
    await page.goto("/pr/example/repo/1");
    await history.waitForHeld(1);
    await expect(page.locator("[data-biff-focused]")).toHaveText("retries: 5,");
    // When history arrives and the viewer shows the approved value
    await history.release();
    await page.getByRole("button", { name: "Historical (1)", exact: true }).waitFor();
    await page.getByLabel("Previously approved: 3", { exact: true }).waitFor({ state: "attached" });
    // Then the viewer fetched the comparison only once
    expect(comparisons).toHaveLength(1);
  });

  test("comparison icons mark the start of each hunk even when the edits come later", async ({
    page,
    biff,
  }) => {
    // Given I read two paragraphs in a new file and approved only the first
    const after =
      "function one() {\n  log(1);\n  return 1;\n}\n\nfunction two() {\n  return 2;\n}\n";
    await createPullRequest(biff, { "example.ts": { after } });
    await seeEveryHunk(biff);
    await approveFirstHunk(biff);
    // When the author edits both paragraphs and adds a third
    const edited = after.replaceAll("1", "3").replace("2", "4");
    await push(biff, { "example.ts": { after: `${edited}\nconst other = true;\n` } });
    await page.goto("/pr/example/repo/1");
    // Then each icon sits beside the function declaration, above the edited body
    await expect
      .poll(() =>
        page
          .locator("[data-gutter] [role=img]")
          .evaluateAll((icons) =>
            icons.map((icon) => [
              icon.parentElement?.dataset.columnNumber,
              icon.getAttribute("aria-label"),
            ]),
          ),
      )
      .toEqual([
        ["1", "Previously approved · needs review"],
        ["6", "Previously seen · no matching approval"],
      ]);
  });

  test("approving a file clears its comparison icon immediately", async ({ page, biff }) => {
    // Given the gutter marks a value I read before
    await createPullRequest(biff, { "example.ts": change("timeout: 5,") });
    await seeEveryHunk(biff);
    await push(biff, { "example.ts": change("timeout: 50,") });
    await page.goto("/pr/example/repo/1");
    const icon = page.getByRole("img", { name: "Previously seen · no matching approval" });
    await icon.waitFor();
    // And saves are slow
    const held = await holdRequests(page, "review.saveApprovals");
    // When I approve the file
    await page.getByLabel("File reviewed", { exact: true }).click();
    await held.waitForHeld(1);
    // Then the icon disappears before the save completes
    await expect(icon).toHaveCount(0);
    await held.release();
  });

  test("the comparison icon stays in place when its line gets the first comment", async ({
    page,
    biff,
  }) => {
    // Given a file with a comparison icon and no comments
    await createPullRequest(biff, { "example.ts": change("timeout: 5,") });
    await approveFirstHunk(biff);
    await push(biff, { "example.ts": change("timeout: 50,") });
    await page.goto("/pr/example/repo/1");
    const icon = page.getByRole("img", { name: "Previously approved · needs review" });
    await icon.waitFor();
    await page.evaluate(() => document.fonts.ready);
    const before = await icon.boundingBox();

    // When the reader comments on the same line
    await page
      .locator('[data-content] > [data-line="1"][data-line-type="change-addition"]')
      .click();
    await page.keyboard.press("c");
    await page.getByLabel("Inline comment").fill("Check the timeout.");
    await page.getByRole("button", { name: "Add to Review" }).click();
    await page.locator("[data-biff-comments]").waitFor();

    // Then the icon keeps its original size and position
    expect(await icon.boundingBox()).toEqual(before);
  });

  test("a comment count leaves room for the comparison icon on the same line", async ({
    page,
    biff,
  }) => {
    // Given the author changed the second line of a hunk I approved
    await createPullRequest(biff, { "example.ts": change("timeout: 5,\nretries: 3,") });
    await approveFirstHunk(biff);
    await push(biff, { "example.ts": change("timeout: 5,\nretries: 4,") });
    // And another reviewer commented on the first line
    await commentOnTimeout(biff);
    // When I open the new version
    await page.goto("/pr/example/repo/1");
    const comment = page.locator("[data-biff-comments]");
    const icon = page.getByRole("img", { name: "Previously approved · needs review" });
    await comment.waitFor();
    await icon.waitFor();
    // Then the comparison icon sits to the right of the comment button
    const right = await comment.evaluate((button) => button.getBoundingClientRect().right);
    expect(await icon.evaluate((node) => node.getBoundingClientRect().left)).toBeGreaterThan(right);
  });

  test("loading a comparison beside a comment keeps the focused line still", async ({
    page,
    biff,
  }) => {
    // Given 114 characters fit on one line at 1600px until the comparison icon widens the gutter
    const lines = `${"x".repeat(114)}\nnext();`;
    await createPullRequest(biff, { "example.ts": change(`timeout: 5,\n${lines}`) });
    await approveFirstHunk(biff);
    await push(biff, { "example.ts": change(`timeout: 50,\n${lines}`) });
    // And another reviewer commented on the edited setting above it
    await commentOnTimeout(biff);
    // And I focus the next line before the comparison loads
    const held = await holdRequests(page, "review.approvedPredecessors");
    await page.goto("/pr/example/repo/1");
    await held.waitForHeld(1);
    await page.locator("[data-biff-comments]").waitFor();
    const focus = page.locator("[data-line='3']");
    await focus.click();
    await expect(page.locator("[data-biff-focused]")).toHaveText("next();");
    await page.evaluate(() => document.fonts.ready);
    const longLine = page.locator('[data-content] > [data-line="2"]');
    const height = await longLine.evaluate((node) => node.getBoundingClientRect().height);
    const top = await focus.evaluate((node) => node.getBoundingClientRect().top);
    // When the comparison widens the gutter and wraps the long line
    await held.release();
    await page.getByRole("img", { name: "Previously approved · needs review" }).waitFor();
    expect(await longLine.evaluate((node) => node.getBoundingClientRect().height)).toBeGreaterThan(
      height,
    );
    // Then the extra wrap above the cursor doesn't move the focused line
    expect(await focus.evaluate((node) => node.getBoundingClientRect().top)).toBeCloseTo(top, 0);
  });

  test("the comparison icon skips folded imports at the start of a hunk", async ({
    page,
    biff,
  }) => {
    // Given I saw a hunk that starts with an import
    const start = 'import log from "log";\nfunction run() {';
    await createPullRequest(biff, { "example.ts": change(`${start}\n  log(1);\n}`) });
    await seeEveryHunk(biff);
    // And the author changed the function body
    await push(biff, { "example.ts": change(`${start}\n  log(2);\n}`) });
    // When I open the review with imports folded
    await page.goto("/pr/example/repo/1");
    await expect(page.locator("[data-biff-focused]")).toHaveText("function run() {");
    // Then the eye sits beside the focused declaration
    await expect(
      page.locator('[data-gutter] [data-column-number="2"] [data-comparison-icon="seen"]'),
    ).toBeVisible();
  });
});

const alias = "example/repo/1";
const pr = { repo: "example/repo", number: 1 };

/** Refresh Biff's cached conversation after Alice comments on the first line. */
async function commentOnTimeout(biff: Biff) {
  await biff.fakes.comments.create.mutate({
    alias,
    author: "alice",
    body: "Is this in seconds?",
    path: "example.ts",
    line: 1,
  });
  await biff.api.pr.conversation.query({ pr, refresh: true });
  await expect
    .poll(async () => (await biff.api.pr.conversation.query({ pr })).sync.refreshing)
    .toBe(false);
}

/** Approve the first hunk through the review API. */
async function approveFirstHunk(biff: Biff) {
  const github = await biff.fakes.pullRequests.read.query({ alias });
  const files = parsePatch(github.patch);
  const [hunk] = await identifyHunks(files);
  const { path, hash, oldLine, newLine, duplicate } = hunk;
  await biff.api.review.saveApprovals.mutate({
    review: pr,
    head: github.activity.head,
    changes: [{ identity: { path, hash, oldLine, newLine, duplicate }, reviewed: true }],
  });
}

/** The earliest version of the PR. The overlapping-version tests open the PR with it, then push `previous`. */
const older: Record<string, FileChange> = { "example.ts": change("older") };

/** The version I reviewed: `example.ts` and `removed.ts` each change their one line. */
const previous: Record<string, FileChange> = {
  "example.ts": change("previous"),
  "removed.ts": change("removed"),
};

/** The current version after a push: `example.ts` changes again and `second.ts` replaces `removed.ts`. */
const current: Record<string, FileChange> = {
  "example.ts": change("current"),
  "second.ts": change("second"),
};

/** A one-line file whose only line changes from `before` to `contents`. */
function change(contents: string): FileChange {
  return { before: "before\n", after: `${contents}\n` };
}

/**
 * `example.ts` with 1000 lines, changing line 1 to `first`, line 980 to `atLine980`, and line 1000
 * to `atLine1000`. The base reads `before` on line 1 and `beforeFar` on lines 980 and 1000.
 *
 * The two changes are far apart, so choosing the first hunk can't pass a test by accident.
 */
function distant(first: string, atLine980: string, atLine1000: string): FileChange {
  const base = Array.from({ length: 1000 }, (_, index) => `line ${index + 1}`);
  base[0] = "before";
  base[979] = "beforeFar";
  base[999] = "beforeFar";
  const after = [...base];
  after[0] = first;
  after[979] = atLine980;
  after[999] = atLine1000;
  return { before: lines(base), after: lines(after) };
}

/** Lines as file text, each ending in a newline. */
function lines(text: string[]): string {
  return text.map((line) => `${line}\n`).join("");
}

/**
 * I reviewed PR 1 at its first version, then a push replaced its code with `current`.
 *
 * The page then opens on the current comparison's first hunk.
 */
async function reviewThenPush(page: Page, biff: Biff): Promise<void> {
  await createPullRequest(biff, previous);
  await submitReview(biff);
  await push(biff, current);
  await openReview(page);
}

/**
 * I reviewed two hunks far apart in `example.ts`, then a push moved the far change to line 1000.
 *
 * So the old hunks are on lines 1 and 980, and the current ones on lines 1 and 1000.
 */
async function distantHunks(page: Page, biff: Biff): Promise<void> {
  await createPullRequest(biff, { "example.ts": distant("previous", "previousFar", "beforeFar") });
  await submitReview(biff);
  await push(biff, { "example.ts": distant("current", "beforeFar", "currentFar") });
  await openReview(page);
}

/**
 * Open PR 1 with `files` and have the server classify its diff, as opening the PR page does.
 *
 * Opening the page also remembers the PR in the inbox. Biff records a submitted review's history
 * only for a PR it remembers.
 */
async function createPullRequest(
  biff: Biff,
  files: Record<string, FileChange>,
  base = "b".repeat(40),
): Promise<void> {
  await biff.fakes.pullRequests.create.mutate({ alias, title: "History", base, files });
  await biff.api.inbox.track.mutate({ pr });
  await loadReview(biff);
}

/** Push a new head whose diff changes `files`, and have the server classify it. */
async function push(biff: Biff, files: Record<string, FileChange>): Promise<void> {
  await biff.fakes.pushes.create.mutate({ alias, files });
  await loadReview(biff);
}

/** Submit my comment review of the PR's current comparison, as the review form does. */
async function submitReview(biff: Biff): Promise<void> {
  const github = await biff.fakes.pullRequests.read.query({ alias });
  await biff.api.pr.submitReview.mutate({
    pr,
    event: "COMMENT",
    commitId: github.activity.head,
    baseCommitId: github.base,
    body: "Reviewed",
    comments: [],
    submissionId: crypto.randomUUID(),
  });
}

/** Record every hunk in the current comparison as seen, as the viewer does when I focus each one. */
async function seeEveryHunk(biff: Biff): Promise<void> {
  const github = await biff.fakes.pullRequests.read.query({ alias });
  const files = parsePatch(github.patch);
  for (const hunk of await identifyHunks(files))
    await biff.api.review.seeHunk.mutate({
      review: pr,
      head: github.activity.head,
      base: github.base,
      identity: {
        path: hunk.path,
        hash: hunk.hash,
        oldLine: hunk.oldLine,
        newLine: hunk.newLine,
        duplicate: hunk.duplicate,
      },
    });
}

/** Load PR 1 as the reader's browser would, and wait until the server has classified its diff. */
async function loadReview(biff: Biff): Promise<void> {
  await biff.api.pr.openDiff.query({ pr });
  await expect
    .poll(async () => (await biff.api.review.reconciliation.query({ review: pr })).state)
    .toBe("ready");
}

/** Open PR 1 and wait for the viewer to focus the current comparison's first change. */
async function openReview(page: Page): Promise<void> {
  await page.goto("/pr/example/repo/1");
  await expect(page.locator("[data-biff-focused]")).toHaveText("current");
}

/** The added lines in the historical reference pane. */
function historicalAdditions(page: Page) {
  return page
    .getByRole("complementary", { name: "Historical hunks", exact: true })
    .locator('[data-line-type="change-addition"][data-line]');
}

/** The deleted lines in the historical reference pane, which hold the old code once compared. */
function historicalDeletions(page: Page) {
  return page
    .getByRole("complementary", { name: "Historical hunks", exact: true })
    .locator('[data-line-type="change-deletion"][data-line]');
}
