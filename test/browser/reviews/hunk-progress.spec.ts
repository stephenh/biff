import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { filesFromPatch, type FileChange } from "../../fakes/FakeWorkingCopyProvider";
import { failRequests } from "../support/requests";
import { expect, test, type Biff } from "../support/server";

test.describe("Hunk progress", () => {
  test.use({ viewport: { width: 1600, height: 1100 }, reducedMotion: "reduce" });

  test("reviewing a replacement leaves the deleted file open at the same path", async ({
    page,
    biff,
  }) => {
    // Given Git replaces an executable with a symlink
    await biff.fakes.workingCopies.create.mutate({
      id: "project",
      files: { a: { before: "echo hello\n", after: "target\n" } },
      patch: readFileSync(new URL("../../fixtures/type-change.patch", import.meta.url), "utf8"),
    });
    await page.goto("/workspaces/project");
    await page.getByRole("button", { name: "Open a", exact: true }).click();
    // When the reader approves the symlink
    const toggle = page.getByRole("button", { name: "File reviewed", exact: true });
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    // Then only the symlink has a review mark in the rail and picker
    await expect(page.locator(".current-file .viewed-file")).toHaveCount(1);
    await expect(page.locator(".file-neighbor .viewed-file")).toHaveCount(0);
    await expect(page.getByRole("img", { name: "1 of 2 files reviewed" })).toBeVisible();
    await page.keyboard.press("Control+p");
    const options = page.getByRole("listbox").getByRole("option");
    await expect(options).toHaveCount(2);
    await expect(options.first().getByLabel("Reviewed", { exact: true })).toHaveCount(0);
    await expect(options.last().getByLabel("Reviewed", { exact: true })).toHaveCount(1);
    await options.first().click();
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await toggle.click();
    await expect(page.getByRole("img", { name: "2 of 2 files reviewed" })).toBeVisible();
  });

  test("reopening a review selects the unfinished entry at the same path", async ({
    page,
    biff,
  }) => {
    // Given the reader approved the deletion but has yet to review the new symlink
    await biff.fakes.workingCopies.create.mutate({
      id: "project",
      files: { a: { before: "echo hello\n", after: "target\n" } },
      patch: readFileSync(new URL("../../fixtures/type-change.patch", import.meta.url), "utf8"),
    });
    await page.goto("/workspaces/project");
    await page.getByRole("button", { name: "File reviewed", exact: true }).click();
    await expect.poll(() => approvalCount(biff)).toBe(3);
    // When the reader reopens the review without a file suffix
    await page.goto("/workspaces/project");
    // Then the viewer resumes at the symlink
    await expect(page.locator(".current-file").getByLabel("Added file")).toBeVisible();
  });

  test("Space saves the current edit and advances to the next unreviewed hunk", async ({
    page,
    biff,
  }) => {
    // Given the first selected hunk of a PR
    await createPullRequest(biff, demoFiles, demoPatch);
    await page.goto("/pr/example/project/12");
    await page.locator("[data-biff-focused]").waitFor();
    // When it is completed with Space
    await page.keyboard.press("Space");
    // Then the next business hunk is selected
    await expect(page.locator("[data-biff-focused]")).toHaveAttribute("data-line", "8");
  });

  test("review progress survives reload and skips the completed initial hunk", async ({
    page,
    biff,
  }) => {
    // Given a PR with a completed first edit
    await createPullRequest(biff, demoFiles, demoPatch);
    await page.goto("/pr/example/project/12");
    await page.locator("[data-biff-focused]").waitFor();
    await page.keyboard.press("Space");
    await expect(page.locator("[data-biff-focused]")).toHaveAttribute("data-line", "8");
    // When the page is reloaded
    await page.reload();
    // Then initial selection skips the persisted reviewed edit
    await expect(page.locator("[data-biff-focused]")).toHaveAttribute("data-line", "8");
  });

  test("p skips reviewed edits", async ({ page, biff }) => {
    // Given a completed first edit and the next edit selected
    await createPullRequest(biff, demoFiles, demoPatch);
    await page.goto("/pr/example/project/12");
    await page.locator("[data-biff-focused]").waitFor();
    await page.keyboard.press("Space");
    await expect(page.locator("[data-biff-focused]")).toHaveAttribute("data-line", "8");
    // When hunk navigation goes backwards
    await page.keyboard.press("p");
    // Then it stays on the first unreviewed edit
    await expect(page.locator("[data-biff-focused]")).toHaveAttribute("data-line", "8");
  });

  test("a failed completion save rolls back the approval without moving the reader", async ({
    page,
    biff,
  }) => {
    // Given progress writes fail but loading succeeds
    await createPullRequest(biff, demoFiles, demoPatch);
    await failRequests(page, "review.saveApprovals", "Disk unavailable");
    await page.goto("/pr/example/project/12");
    await page.locator("[data-biff-focused]").waitFor();
    // When Space attempts to persist completion
    await page.keyboard.press("Space");
    await page
      .locator(".activity-panel .activity-failure")
      .filter({ hasText: "Disk unavailable" })
      .first()
      .waitFor({ state: "attached" });
    // Then Space has already advanced, and the failed hunk is unreviewed again for retry
    await expect(page.getByLabel("Hunk review progress")).toHaveAttribute(
      "aria-valuetext",
      "0 of 4 hunks reviewed",
    );
  });

  test("completing a hunk preserves rendered rows during the smooth scroll", async ({
    page,
    biff,
  }) => {
    // Given normal motion and the current diff already rendered
    await createPullRequest(biff, demoFiles, demoPatch);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto("/pr/example/project/12");
    await page.locator("[data-biff-focused]").waitFor();
    // Font loading can invalidate native wrapped-row measurements independently of approval.
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    await page.evaluate(() => {
      const row = document
        .querySelector("diffs-container")!
        .shadowRoot!.querySelector("[data-line]")!;
      row.setAttribute("data-preserve-test", "original");
    });
    // When completing the hunk applies reviewed styling and starts navigation
    await page.keyboard.press("Space");
    await expect(page.locator("[data-biff-focused]")).toHaveAttribute("data-line", "8");
    // Then Pierre has kept the original rendered row instead of rebuilding the code
    await expect(page.locator('[data-preserve-test="original"]')).toHaveCount(1);
  });

  test("lowercase line navigation still enters reviewed code", async ({ page, biff }) => {
    // Given a completed first edit and a later hunk selected
    await createPullRequest(biff, demoFiles, demoPatch);
    await page.goto("/pr/example/project/12");
    await page.locator("[data-biff-focused]").waitFor();
    await page.keyboard.press("Space");
    await expect(page.locator("[data-biff-focused]")).toHaveAttribute("data-line", "8");
    // When line navigation moves back through the visible lines
    for (let count = 0; count < 5; count++) await page.keyboard.press("k");
    // Then the completed addition remains an ordinary line-navigation stop
    await expect(page.locator("[data-biff-focused]")).toHaveAttribute("data-line", "3");
  });

  test("completing the last hunk checks the single Reviewed flag", async ({ page, biff }) => {
    // Given a file with one reviewable hunk
    await createPullRequest(biff, {
      "src/reviews.ts": { before: "old value\n", after: "new value\n" },
    });
    await page.goto("/pr/example/project/12");
    await expect(page.getByRole("button", { name: "File reviewed", exact: true })).toBeEnabled();
    // Space acts on the focused hunk, which can appear after the file controls are ready.
    await page.locator("[data-biff-focused]").waitFor();

    // When the reader completes its only hunk
    await page.keyboard.press("Space");

    // Then the file is reviewed without a separate file-level action
    await expect(page.getByRole("button", { name: "File reviewed", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  test("flagging a hunk advances and uppercase navigation returns to it after reload", async ({
    page,
    biff,
  }) => {
    // Given a fully loaded PR review
    await createPullRequest(biff, demoFiles, demoPatch);
    await page.goto("/pr/example/project/12");
    await expect(page.getByRole("progressbar", { name: "Hunk review progress" })).toHaveAttribute(
      "aria-valuetext",
      "0 of 4 hunks reviewed",
    );
    await page.locator("[data-biff-focused]").waitFor();
    // When the reader flags the first hunk and reloads
    await page.keyboard.press("!");
    await expect(page.getByRole("button", { name: "Follow-ups (1)", exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("button", { name: "Follow-ups (1)", exact: true })).toBeVisible();
    // Review keys are ignored until the reloaded file finishes preparing.
    await page.locator('.file-stage[aria-busy="false"]').waitFor();
    await page.keyboard.press("N");
    // Then follow-up navigation reaches the reviewed hunk
    await expect(page.getByRole("status").filter({ hasText: "Follow-up 1 of 1" })).toBeVisible();
    await expect(page.getByRole("progressbar", { name: "Hunk review progress" })).toHaveAttribute(
      "aria-valuetext",
      "1 of 4 hunks reviewed",
    );
  });

  test("semantic hunk navigation skips folded imports and selects the next function", async ({
    page,
    biff,
  }) => {
    // Given a new file containing imports and two functions in a single Git hunk
    await openWorkingCopy(page, biff, {
      "file.ts": { after: 'import A from "a";\n\nfunction first() {}\n\nfunction second() {}\n' },
    });
    await page.getByRole("button", { name: "1 Import change", exact: true }).waitFor();

    // When moving to the next review unit
    await page.keyboard.press("n");

    // Then navigation reaches the second function inside the same all-green hunk
    await expect(page.locator("[data-biff-focused]")).toHaveText("function second() {}");
  });

  test("semantic hunk completion survives a fifth-function edit after reload", async ({
    page,
    biff,
  }) => {
    // Given ten newly added functions reviewed through the existing hunk shortcut
    const source = Array.from(
      { length: 10 },
      (_, index) => `function f${index + 1}() { return ${index}; }\n`,
    ).join("\n");
    await openWorkingCopy(page, biff, { "file.ts": { after: source } });
    for (let count = 1; count <= 10; count++) {
      await page.keyboard.press("Space");
      await page.locator(`[aria-label="Hunk review progress"][aria-valuenow="${count}"]`).waitFor();
    }
    // And approvals are durable before reloading; the counter above is optimistic.
    await expect.poll(() => approvalCount(biff)).toBe(10);
    // And the fifth function grows while the others retain their exact text
    await biff.fakes.workingCopies.update.mutate({
      id: "project",
      files: {
        "file.ts": {
          after: source.replace("return 4;", "\n  const value = 40;\n  return value;\n"),
        },
      },
    });

    // When the review loads the new snapshot
    await page.reload();

    // Then the existing UI retains the other nine hunk approvals
    await expect(page.getByRole("progressbar", { name: "Hunk review progress" })).toHaveAttribute(
      "aria-valuetext",
      "9 of 10 hunks reviewed",
    );
  });

  test("the file picker shows reviewed and total semantic hunks for every file", async ({
    page,
    biff,
  }) => {
    // Given files with two and three independently reviewable functions
    await openWorkingCopy(page, biff, hunkProgressFiles);
    // And the first function has been marked reviewed
    await page.keyboard.press("Space");
    await page.locator('.hunk-progress[aria-valuetext="1 of 2 hunks reviewed"]').waitFor();

    // When opening the file picker
    await page.keyboard.press("Control+p");

    // Then each file shows its own reviewed/total hunk count
    await expect
      .poll(() => pickerProgress(page))
      .toEqual(["1 of 2 hunks reviewed", "0 of 3 hunks reviewed"]);
  });

  test("the picker lists a pending mode change before a completed file", async ({ page, biff }) => {
    // Given the reader approves the first file and the second only changes permissions
    await biff.fakes.workingCopies.create.mutate({
      id: "project",
      files: {
        "a.ts": { before: "old\n", after: "new\n" },
        "run.sh": { before: "echo ok\n", after: "echo ok\n" },
      },
      patch: `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1 +1 @@
-old
+new
diff --git a/run.sh b/run.sh
old mode 100644
new mode 100755
`,
    });
    await page.goto("/workspaces/project");
    const toggle = page.getByRole("button", { name: "File reviewed", exact: true });
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    // When the reader opens the picker
    await page.keyboard.press("Control+p");
    // Then the pending mode change comes first even though it has no text hunks
    await expect(page.getByRole("listbox").getByRole("option")).toHaveText([/run\.sh/, /a\.ts/]);
  });

  test("filtering the file picker keeps progress attached to its original file", async ({
    page,
    biff,
  }) => {
    // Given different progress totals for two files
    await openWorkingCopy(page, biff, hunkProgressFiles);
    await page.keyboard.press("Space");
    await page.locator('.hunk-progress[aria-valuetext="1 of 2 hunks reviewed"]').waitFor();
    await page.keyboard.press("Control+p");

    // When filtering to only the second file
    await page.getByRole("combobox", { name: "Search files", exact: true }).fill("second.ts");

    // Then the remaining row retains the second file's counts, not the first row's counts
    await expect.poll(() => pickerProgress(page)).toEqual(["0 of 3 hunks reviewed"]);
  });

  test("file-picker hunk totals exclude folded import-only hunks", async ({ page, biff }) => {
    // Given imports followed by two added functions in one Git hunk, with their complete source
    await openWorkingCopy(page, biff, {
      "file.ts": {
        after:
          'import A from "a";\nimport B from "b";\n\nfunction first() {}\n\nfunction second() {}\n',
      },
    });

    // When opening the file picker
    await page.keyboard.press("Control+p");

    // Then only the two functions contribute to reviewable hunk totals
    await expect.poll(() => pickerProgress(page)).toEqual(["0 of 2 hunks reviewed"]);
  });

  test("file pickers without saved review progress show hunk totals only", async ({
    page,
    biff,
  }) => {
    // Given a single-commit view without shared hunk review marks
    await createPullRequest(biff, hunkProgressFiles);
    await page.goto(`/pr/example/project/12?commit=${first}`);
    await page.locator("[data-biff-focused]").waitFor();

    // When opening its file picker
    await page.keyboard.press("Control+p");

    // Then the counts do not imply saved completion state where none exists
    await expect.poll(() => pickerProgress(page)).toEqual(["2 hunks", "3 hunks"]);
  });

  test("GraphQL hunk navigation uses blank-line chunks", async ({ page, biff }) => {
    // Given two added definitions in one native GraphQL hunk
    await openWorkingCopy(page, biff, {
      "api.graphql": { after: "type First {\n  id: ID!\n}\n\ntype Second {\n  name: String!\n}\n" },
    });

    // When navigating to the next review unit
    await page.keyboard.press("n");

    // Then navigation skips the separator and selects the next definition
    await expect(page.locator("[data-biff-focused]")).toHaveText("type Second {");
  });

  test("plain-text chunks can be reviewed independently", async ({ page, biff }) => {
    // Given an extensionless text file containing two chunks
    await openWorkingCopy(page, biff, {
      NOTICE: { after: "First section\ncontinued.\n\nSecond section.\n" },
    });

    // When completing the first chunk
    await page.keyboard.press("Space");

    // Then the second chunk is still independently unreviewed
    await expect(page.getByRole("progressbar", { name: "Hunk review progress" })).toHaveAttribute(
      "aria-valuetext",
      "1 of 2 hunks reviewed",
    );
  });

  test("approving the last hunk wraps to pending work in the same file before the next file", async ({
    page,
    biff,
  }) => {
    // Given the last hunk of the first file, with its earlier hunk still unreviewed
    await openWorkingCopy(page, biff, hunkProgressFiles);
    await page.keyboard.press("n");
    await page.locator("[data-biff-focused]").filter({ hasText: "function firstB()" }).waitFor();

    // When approving the last hunk
    await page.keyboard.press("Space");

    // Then the first pending hunk in this file takes priority over the next file
    await expect(page.locator("[data-biff-focused]")).toHaveText("function firstA() {}");
  });

  test("approval wraps within the final file too", async ({ page, biff }) => {
    // Given the final hunk of the only file, with an earlier pending hunk
    await openWorkingCopy(page, biff, {
      "only.ts": { after: "function first() {}\n\nfunction last() {}\n" },
    });
    await page.keyboard.press("n");
    await page.locator("[data-biff-focused]").filter({ hasText: "function last()" }).waitFor();

    // When completing its final hunk
    await page.keyboard.press("Space");

    // Then earlier pending work is selected rather than staying at the file's end
    await expect(page.locator("[data-biff-focused]")).toHaveText("function first() {}");
  });

  test("approval wraparound skips earlier reviewed hunks", async ({ page, biff }) => {
    // Given a reviewed first hunk and an unreviewed middle hunk
    await openWorkingCopy(page, biff, {
      "only.ts": { after: "function first() {}\n\nfunction middle() {}\n\nfunction last() {}\n" },
    });
    await page.keyboard.press("Space");
    await page.locator("[data-biff-focused]").filter({ hasText: "function middle()" }).waitFor();
    // And the reader has skipped to the last hunk
    await page.keyboard.press("n");
    await page.locator("[data-biff-focused]").filter({ hasText: "function last()" }).waitFor();

    // When completing that last hunk
    await page.keyboard.press("Space");

    // Then wrapping selects the first unreviewed hunk, not the already reviewed first one
    await expect(page.locator("[data-biff-focused]")).toHaveText("function middle() {}");
  });

  test("approval advances to the next file once the current file has no pending hunks", async ({
    page,
    biff,
  }) => {
    // Given the first file's earlier hunk is already complete
    await openWorkingCopy(page, biff, hunkProgressFiles);
    await page.keyboard.press("Space");
    await page.locator("[data-biff-focused]").filter({ hasText: "function firstB()" }).waitFor();

    // When approving its final pending hunk
    await page.keyboard.press("Space");

    // Then navigation can advance to the next file
    await expect(page.locator("[data-biff-focused]")).toHaveText("function secondA() {}");
  });

  test("manual next-hunk navigation remains directional rather than wrapping", async ({
    page,
    biff,
  }) => {
    // Given earlier pending work in the current file and its last hunk selected
    await openWorkingCopy(page, biff, hunkProgressFiles);
    await page.keyboard.press("n");
    await page.locator("[data-biff-focused]").filter({ hasText: "function firstB()" }).waitFor();

    // When navigating forward without approving the current hunk
    await page.keyboard.press("n");

    // Then explicit forward navigation still reaches the next file
    await expect(page.locator("[data-biff-focused]")).toHaveText("function secondA() {}");
  });

  test("overall hunk totals exclude every auto-reviewed file pattern", async ({ page, biff }) => {
    // Given one business hunk and changes in all supported generated-file patterns
    await biff.fakes.workingCopies.create.mutate({ id: "project", files: autoReviewedFiles });

    // When loading a review with no saved approvals
    await page.goto("/workspaces/project");

    // Then generated files inflate neither the reviewed numerator nor the total
    await expect(
      page.getByRole("progressbar", { name: "Overall review progress" }),
    ).toHaveAttribute("aria-valuetext", "0 of 1 hunks reviewed");
  });

  test("manually reviewed business hunks still count toward overall completion", async ({
    page,
    biff,
  }) => {
    // Given one business hunk beside auto-reviewed generated files
    await openWorkingCopy(page, biff, autoReviewedFiles);

    // When approving the business hunk
    await page.keyboard.press("Space");

    // Then its approval contributes to the same one-hunk total
    await expect(
      page.getByRole("progressbar", { name: "Overall review progress" }),
    ).toHaveAttribute("aria-valuetext", "1 of 1 hunks reviewed");
  });

  test("file picker labels auto-reviewed files instead of counting their hunks", async ({
    page,
    biff,
  }) => {
    // Given ordinary and auto-reviewed files with real text changes
    await openWorkingCopy(page, biff, autoReviewedFiles);

    // When opening the file picker
    await page.keyboard.press("Control+p");

    // Then only the business file has a hunk count
    await expect
      .poll(() => pickerProgress(page))
      .toEqual([
        "0 of 1 hunks reviewed",
        ...Array(10).fill("Auto-reviewed; excluded from hunk totals"),
      ]);
  });

  test("new metadata patterns are actually reviewed without a saved approval", async ({
    page,
    biff,
  }) => {
    // Given a changed metadata file and no saved marks
    await biff.fakes.workingCopies.create.mutate({
      id: "project",
      files: {
        "nested/metadata.ts": { after: "export const first = 1;\nexport const second = 2;\n" },
      },
    });

    // When viewing the generated file directly
    await page.goto("/workspaces/project");

    // Then the file-level review flag is already checked
    await expect(page.getByRole("button", { name: "File reviewed", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  test("auto-reviewed file controls explain why there is no per-file hunk total", async ({
    page,
    biff,
  }) => {
    // Given a changed generated file
    await biff.fakes.workingCopies.create.mutate({
      id: "project",
      files: {
        "nested/AuthorCodegen.ts": { after: "export const first = 1;\nexport const second = 2;\n" },
      },
    });

    // When opening its review controls
    await page.goto("/workspaces/project");

    // Then the file shows its automatic status rather than a misleading completed-hunk count
    await expect(page.locator(".hunk-progress")).toHaveText("Auto-reviewed");
  });

  test("a review containing only auto-reviewed files has zero reviewable hunks", async ({
    page,
    biff,
  }) => {
    // Given a generated schema enum file with multiple chunks
    await biff.fakes.workingCopies.create.mutate({
      id: "project",
      files: { "schema/enums.graphql": { after: "enum First { ONE }\n\nenum Second { TWO }\n" } },
    });

    // When loading its overall progress
    await page.goto("/workspaces/project");

    // Then no generated chunks enter the total
    await expect(
      page.getByRole("progressbar", { name: "Overall review progress" }),
    ).toHaveAttribute("aria-valuetext", "0 of 0 hunks reviewed");
  });

  test("single-commit file pickers also exclude auto-reviewed hunk counts", async ({
    page,
    biff,
  }) => {
    // Given a single-commit view without saved hunk progress
    await createPullRequest(biff, autoReviewedFiles);
    await page.goto(`/pr/example/project/12?commit=${first}`);
    await page.locator("[data-biff-focused]").waitFor();

    // When opening its file picker
    await page.keyboard.press("Control+p");

    // Then raw diff counts do not reintroduce generated hunks
    await expect
      .poll(() => pickerProgress(page))
      .toEqual(["1 hunk", ...Array(10).fill("Auto-reviewed; excluded from hunk totals")]);
  });

  test("hunk navigation stops at blank lines inside a TypeScript function", async ({
    page,
    biff,
  }) => {
    // Given a function with two paragraphs inside one Git addition
    await openWorkingCopy(page, biff, {
      "file.ts": {
        after:
          "function pruneIdOnlyJoins() {\n  const joins = findJoins();\n\n  prune(joins);\n}\n",
      },
    });

    // When moving to the next review unit
    await page.keyboard.press("n");

    // Then navigation selects the next paragraph rather than skipping the function body
    await expect(page.locator("[data-biff-focused]")).toHaveText("  prune(joins);");
  });

  test("N wraps from the last follow-up to the first", async ({ page, biff }) => {
    // Given the reader flagged the first two hunks and moved to the third
    await flagTwoHunks(page, biff);
    // And follow-up navigation has reached the second follow-up
    await page.keyboard.press("N");
    await expect(page.getByRole("status").filter({ hasText: "Follow-up 1 of 2" })).toBeVisible();
    await page.keyboard.press("N");
    await expect(page.getByRole("status").filter({ hasText: "Follow-up 2 of 2" })).toBeVisible();

    // When the reader moves to the next follow-up
    await page.keyboard.press("N");

    // Then navigation wraps to the first follow-up
    await expect(page.getByRole("status").filter({ hasText: "Follow-up 1 of 2" })).toBeVisible();
  });

  test("P wraps from the first follow-up to the last", async ({ page, biff }) => {
    // Given the reader flagged the first two hunks
    await flagTwoHunks(page, biff);
    // And follow-up navigation has reached the first follow-up
    await page.keyboard.press("N");
    await expect(page.getByRole("status").filter({ hasText: "Follow-up 1 of 2" })).toBeVisible();

    // When the reader moves to the previous follow-up
    await page.keyboard.press("P");

    // Then navigation wraps to the last follow-up
    await expect(page.getByRole("status").filter({ hasText: "Follow-up 2 of 2" })).toBeVisible();
  });

  test("P with no follow-up selected opens the nearest one above the cursor", async ({
    page,
    biff,
  }) => {
    // Given the reader flagged the first two hunks and moved to the third
    await flagTwoHunks(page, biff);
    // When the reader moves to the previous follow-up
    await page.keyboard.press("P");
    // Then the second follow-up, the nearest one above, is selected
    await expect(page.getByRole("status").filter({ hasText: "Follow-up 2 of 2" })).toBeVisible();
  });

  test("approving a rewritten paragraph leaves later paragraphs unreviewed", async ({
    page,
    biff,
  }) => {
    // Given a PR that replaces three lines with three paragraphs
    await createPullRequest(biff, {
      "README.md": {
        before: "Open the desktop app.\nChoose a project.\nLoad the diff.\n",
        after: "Open the reader.\n\nPick a file.\n\nReview the changes.\n",
      },
    });
    // And I open the first paragraph
    await page.goto("/pr/example/project/12");
    await page.locator("[data-biff-focused]").waitFor();
    // When I approve the first paragraph
    await page.keyboard.press("Space");
    // Then only one of the three paragraphs counts as reviewed
    await expect(
      page.getByRole("progressbar", { name: "Overall review progress" }),
    ).toHaveAttribute("aria-valuetext", "1 of 3 hunks reviewed");
  });

  test("a divider marks the first new paragraph after a replacement", async ({ page, biff }) => {
    // Given a replacement followed by a new paragraph
    await openWorkingCopy(page, biff, {
      "README.md": { before: "Old instructions.\n", after: "Open the reader.\n\nPick a file.\n" },
    });
    // When I navigate to the new paragraph
    await page.keyboard.press("n");
    // Then the focused line starts a visibly separate hunk
    await expect(page.locator('[data-biff-focused][data-line="3"]')).toHaveCSS(
      "background-image",
      /linear-gradient/,
    );
  });

  test("the focus bar marks only the active paragraph’s lines", async ({ page, biff }) => {
    // Given two paragraphs in one added block
    await openWorkingCopy(page, biff, {
      "README.md": { after: "Open the reader.\n\nPick a file.\nRead the changes.\n" },
    });
    // When I move to the second paragraph
    await page.keyboard.press("n");
    // Then only the second paragraph has the bright green bar
    const gutters = page.locator("[data-gutter] > [data-column-number]");
    await expect
      .poll(() =>
        gutters.evaluateAll((rows) =>
          rows.map((row) => {
            const bar = getComputedStyle(row, "::before");
            return bar.content === "none" ? "none" : bar.borderLeft;
          }),
        ),
      )
      .toEqual(["none", "none", "5px solid rgb(167, 230, 191)", "5px solid rgb(167, 230, 191)"]);
  });

  test("approving a hunk dims its line numbers with its code", async ({ page, biff }) => {
    // Given one change in a pull request
    await createPullRequest(biff, { "demo.ts": { after: "const value = 1;\n" } });
    await page.goto("/pr/example/project/12");
    await page.locator("[data-biff-focused]").waitFor();
    // When I approve it
    await page.keyboard.press("Space");
    // Then its code is dimmed
    await expect(page.locator('[data-content] > [data-line="1"]')).toHaveCSS("opacity", "0.58");
    // And so is its line number
    await expect(page.locator('[data-column-number="1"] > [data-line-number-content]')).toHaveCSS(
      "opacity",
      "0.58",
    );
  });

  test("approving the last hunk dims its focus bar in place", async ({ page, biff }) => {
    // Given one change in a pull request
    await createPullRequest(biff, { "demo.ts": { after: "const value = 1;\n" } });
    await page.goto("/pr/example/project/12");
    await page.locator("[data-biff-focused]").waitFor();
    // When I approve it
    await page.keyboard.press("Space");
    // Then the bar stays on the approved hunk in muted green
    await expect(page.locator('[data-column-number="1"]')).toHaveCSS(
      "border-left",
      "5px solid rgb(72, 132, 98)",
      { pseudo: "before" },
    );
  });
});

const alias = "example/project/12";

/** PR 12's first commit; its second commit is the PR's head. */
const first = "b".repeat(40);

/** `demo.diff`, whose files are `src/reviews.ts`, `src/schema/review.graphql` and `src/settings.json`. */
const demoPatch = readFileSync(new URL("../../fixtures/demo.diff", import.meta.url), "utf8");
const demoFiles = filesFromPatch(demoPatch);

/**
 * Two new files with several functions in each native Git hunk, so the picker's counts match the
 * hunks that Space and `n` stop at.
 */
const hunkProgressFiles: Record<string, FileChange> = {
  "first.ts": { after: "function firstA() {}\n\nfunction firstB() {}\n" },
  "second.ts": {
    after: "function secondA() {}\n\nfunction secondB() {}\n\nfunction secondC() {}\n",
  },
};

/** A new `package.json` to review by hand, beside a new file for each generated-file rule. */
const autoReviewedFiles: Record<string, FileChange> = {
  "package.json": { after: '{ "version": "2.0.0" }\n' },
  "schema.graphql": { after: "type First { id: ID! }\n\ntype Second { id: ID! }\n" },
  "yarn.lock": { after: 'first@1:\n  version "1"\n\nsecond@2:\n  version "2"\n' },
  "nested/.history.json": { after: '{ "events": [] }\n' },
  "nested/metadata.ts": { after: "export const first = 1;\nexport const second = 2;\n" },
  "nested/AuthorCodegen.ts": { after: "export const first = 1;\nexport const second = 2;\n" },
  "schema/enums.graphql": { after: "enum First { ONE }\n\nenum Second { TWO }\n" },
  "src/entities/entities.ts": { after: "export const first = 1;\nexport const second = 2;\n" },
  "src/entities/codegen/metadata-docs.ts": {
    after: "export const first = 1;\nexport const second = 2;\n",
  },
  "graphql-codegen-joist.mjs": { after: "export const first = 1;\nexport const second = 2;\n" },
  "src/resolvers/enumResolvers.ts": {
    after: "export const first = 1;\nexport const second = 2;\n",
  },
};

/** Open the `project` working copy, whose change edits `files`, and wait for a focused line. */
async function openWorkingCopy(
  page: Page,
  biff: Biff,
  files: Record<string, FileChange>,
): Promise<void> {
  await biff.fakes.workingCopies.create.mutate({ id: "project", files });
  await page.goto("/workspaces/project");
  await page.locator("[data-biff-focused]").waitFor();
}

/**
 * Open my PR 12, "Improve the viewer", with two commits that each change `files`.
 *
 * The first commit is `b…b`, and a push adds the head `a…a`. GitHub serves `patch` as the diff when
 * given. Regenerating the demo patch from `demoFiles` moves `reviewLabel`'s closing brace
 * and changes where the next hunk starts.
 */
async function createPullRequest(
  biff: Biff,
  files: Record<string, FileChange>,
  patch?: string,
): Promise<void> {
  await biff.fakes.pullRequests.create.mutate({
    alias,
    title: "Improve the viewer",
    author: "reviewer",
    head: first,
    base: "c".repeat(40),
    files,
    ...(patch && { patch }),
  });
  await biff.fakes.pushes.create.mutate({
    alias,
    head: "a".repeat(40),
    files,
    ...(patch && { patch }),
  });
}

/** How many hunk approvals the server saved for the `project` working copy's review. */
async function approvalCount(biff: Biff): Promise<number> {
  // The page loaded this review already; loading it again finds the same one.
  const review = await biff.api.workingCopies.openDiff.query({ id: "project" });
  const approvals = await biff.api.review.approvals.query({
    review: { workingCopy: "project", id: review.identity!.id },
  });
  return approvals.length;
}

/** Read each file-picker row's progress label in row order; the ring's accessible name carries the hunk count. */
function pickerProgress(page: Page) {
  return page
    .locator(".file-picker-results .file-progress")
    .evaluateAll((rings) => rings.map((ring) => ring.getAttribute("aria-label")));
}

/** Open PR 12 and flag its first two hunks; each flag advances, so the third hunk ends up selected. */
async function flagTwoHunks(page: Page, biff: Biff): Promise<void> {
  await createPullRequest(biff, demoFiles, demoPatch);
  await page.goto("/pr/example/project/12");
  await expect(page.getByRole("progressbar", { name: "Hunk review progress" })).toHaveAttribute(
    "aria-valuetext",
    "0 of 4 hunks reviewed",
  );
  await page.locator('.file-stage[aria-busy="false"]').waitFor();
  await page.keyboard.press("!");
  await expect(page.getByRole("button", { name: "Follow-ups (1)", exact: true })).toBeVisible();
  await page.keyboard.press("!");
  await expect(page.getByRole("button", { name: "Follow-ups (2)", exact: true })).toBeVisible();
}
