import { readFileSync } from "node:fs";
import { parsePatchFiles } from "@pierre/diffs";
import { identifyHunks } from "../../../src/shared/diffs/hunkIdentity";
import { filesFromPatch, type FileChange } from "../../fakes/FakeWorkingCopyProvider";
import { holdRequests } from "../support/requests";
import { expect, test, type Biff } from "../support/server";

test.describe("Review URLs", () => {
  test.use({ viewport: { width: 1600, height: 1100 }, reducedMotion: "reduce" });

  test("working-copy routes retain the revision and support browser history", async ({
    page,
    biff,
  }) => {
    // Given an explicit single-revision review (the dashboard defaults to All changes)
    await createWorkingCopy(biff, demoFiles, { files: demoFiles });
    await page.goto("/workspaces/project?rev=@");

    // When the previous revision is selected
    await page.getByLabel("JJ revision").selectOption("@-");

    // Then the selected revision has its own URL and rendered diff
    await expect(page).toHaveURL("/workspaces/project/f/reviews.ts?rev=%40-");
    await expect(page).toHaveTitle("@- · mmmmmmmm — Biff");
    await expect(page.locator("[data-biff-focused]")).toBeVisible();
    await page.goBack();
    await expect(page.getByLabel("JJ revision")).toHaveValue("@");
  });

  test("empty JJ revisions show a normal no-changes state", async ({ page, biff }) => {
    // Given a working commit without a diff
    await createWorkingCopy(biff, {});

    // When its direct URL is opened
    await page.goto("/workspaces/project?rev=@");

    // Then the revision selector stays usable alongside the empty state
    await expect(page.getByRole("heading", { name: "No changes" })).toBeVisible();
    await expect(page.getByLabel("JJ revision")).toBeEnabled();
  });

  test("PR routes can select an existing commit", async ({ page, biff }) => {
    // Given a PR opened from the dashboard
    await createPullRequest(biff);
    await syncInbox(biff);
    await page.goto("/prs");
    await page.getByRole("link", { name: "Improve the viewer", exact: true }).click();

    // When a commit is selected
    await page.getByLabel("PR commit").selectOption(first);

    // Then the URL and viewer follow that commit
    await expect(page).toHaveURL(`/pr/example/project/12/f/reviews.ts?commit=${first}`);
    await expect(page).toHaveTitle("Improve the viewer · bbbbbbbb — Biff");
    await expect(page.locator("[data-biff-focused]")).toBeVisible();
  });

  test("browser reload keeps the selected PR file instead of the first unreviewed file", async ({
    page,
    biff,
  }) => {
    // Given the reader navigated to the last file
    await createPullRequest(biff);
    await page.goto("/pr/example/project/12");
    await page.locator("[data-biff-focused]").waitFor();
    await page.keyboard.press("Control+p");
    await page.getByRole("combobox", { name: "Search files", exact: true }).fill("settings.json");
    await page.keyboard.press("Enter");

    // When the tab reloads
    await page.reload();

    // Then it keeps the file selected before reload
    await expect(page.getByLabel("Current file")).toHaveText("settings.json");
  });

  test("reload restores a working-copy file by path after reordering", async ({ page, biff }) => {
    // Given the reader selected settings.json
    await createWorkingCopy(biff, demoFiles);
    await page.goto("/workspaces/project");
    await page.locator("[data-biff-focused]").waitFor();
    await page.keyboard.press("Control+p");
    await page.getByRole("combobox", { name: "Search files", exact: true }).fill("settings.json");
    await page.keyboard.press("Enter");
    // And an amend moves that file to the front of the patch
    const sections = demoPatch.split(/(?=^diff --git )/m);
    await biff.fakes.workingCopies.update.mutate({
      id: "project",
      files: demoFiles,
      patch: [sections[2], sections[0], sections[1]].join(""),
    });

    // When the browser tab reloads
    await page.reload();

    // Then selection follows the file rather than its previous index
    await expect(page.getByLabel("Current file")).toHaveText("settings.json");
  });

  test("working-copy file URLs preserve the selected revision across reload", async ({
    page,
    biff,
  }) => {
    // Given a working-copy revision with its first file selected
    await createWorkingCopy(biff, demoFiles, { files: demoFiles });
    await page.goto("/workspaces/project?rev=@-");
    await page.locator("[data-biff-focused]").waitFor();

    // When the reader moves to another file and reloads
    await page.keyboard.press("l");
    await page.reload();

    // Then the URL and viewer retain that file and revision; the hash only records the focused line
    await expect
      .poll(() => page.url().split("#")[0])
      .toBe(`${biff.origin}/workspaces/project/f/review.graphql?rev=@-`);
    await expect(page.getByLabel("Current file")).toHaveText("review.graphql");
  });

  test("a reviewed PR file in the URL wins over delayed review progress", async ({
    page,
    biff,
  }) => {
    // Given a reviewed file explicitly linked from a PR
    await createPullRequest(biff);
    await approveFile(biff, "src/reviews.ts");
    // And saved progress arrives after the page opens
    const held = await holdRequests(page, "review.approvals");
    await page.goto("/pr/example/project/12/f/reviews.ts");
    await expect(page.getByLabel("Current file")).toHaveText("reviews.ts");

    // When saved review state arrives
    await held.waitForHeld(1);
    await held.release();
    await expect(page.getByRole("button", { name: "File reviewed", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // Then selection remains on the requested file even though other files need review
    await expect(page.getByLabel("Current file")).toHaveText("reviews.ts");
  });

  test("duplicate file links survive reordering and open in a fresh tab", async ({
    page,
    biff,
  }) => {
    // Given duplicate basenames in reverse path order
    const client = { before: "const client = 1;\n", after: "const client = 2;\n" };
    const server = { before: "const server = 1;\n", after: "const server = 2;\n" };
    await createWorkingCopy(biff, { "server/foo.ts": server, "client/foo.ts": client });
    await page.goto("/workspaces/project");
    await expect(page).toHaveURL("/workspaces/project/f/foo.ts-2");
    // And an amend changes the patch order before sharing
    await biff.fakes.workingCopies.update.mutate({
      id: "project",
      files: { "client/foo.ts": client, "server/foo.ts": server },
    });

    // When a fresh tab opens the shared link without session storage
    const shared = await page.context().newPage();
    await shared.goto(page.url());

    // Then the same full-path file opens
    await expect(shared.locator("[data-biff-focused]")).toHaveText("const server = 2;");
  });

  test("missing file links fall back to the first file and repair the URL", async ({
    page,
    biff,
  }) => {
    // Given a PR link to a file that is no longer present
    await createPullRequest(biff);
    const link = `/pr/example/project/12/f/deleted.ts?commit=${first}`;

    // When the link opens
    await page.goto(link);

    // Then the first file replaces the missing selection
    await expect(page).toHaveURL(`/pr/example/project/12/f/reviews.ts?commit=${first}`);
    await expect(page.getByLabel("Current file")).toHaveText("reviews.ts");
  });

  test("encoded file links retain special characters after reload", async ({ page, biff }) => {
    // Given a filename containing URL delimiters, Unicode, and a literal percent escape
    const name = "café #?%20.ts";
    await createWorkingCopy(biff, { [`src/${name}`]: { after: "const value = 2;\n" } });

    // When its encoded file link opens and reloads
    await page.goto(`/workspaces/project/f/${encodeURIComponent(name)}`);
    await page.locator("[data-biff-focused]").waitFor();
    await page.reload();

    // Then the original filename is selected
    await expect(page.getByLabel("Current file")).toHaveText(name);
  });

  test("each file choice adds one jump-history entry", async ({ page, biff }) => {
    // Given a review opened from the working copies dashboard
    await createWorkingCopy(biff, demoFiles);
    await page.goto("/workspaces");
    await page.getByRole("link", { name: "project", exact: true }).click();
    await page.locator("[data-biff-focused]").waitFor();

    // When the reader chooses the next file twice and goes back once
    await page.keyboard.press("l");
    await page.keyboard.press("l");
    // The hash only records the focused line.
    await expect
      .poll(() => page.url().split("#")[0])
      .toBe(`${biff.origin}/workspaces/project/f/settings.json`);
    await page.goBack();

    // Then Back returns to the previous file choice, as docs/symbol-navigation.md describes for jumps
    await expect
      .poll(() => page.url().split("#")[0])
      .toBe(`${biff.origin}/workspaces/project/f/review.graphql`);
  });

  test("browser history restores a file URL without remounting the review", async ({
    page,
    biff,
  }) => {
    // Given another file URL in the same review's browser history
    await createWorkingCopy(biff, demoFiles);
    await page.goto("/workspaces/project/f/reviews.ts");
    await page.locator("[data-biff-focused]").waitFor();
    await page.evaluate(() => history.pushState(null, "", "/workspaces/project/f/settings.json"));
    await expect(page.getByLabel("Current file")).toHaveText("settings.json");

    // When the reader goes back to the earlier file URL
    await page.goBack();

    // Then selection follows browser history
    await expect(page.getByLabel("Current file")).toHaveText("reviews.ts");
  });

  test("g g opens GitHub from a PR file URL", async ({ page, biff }) => {
    // Given a PR opened at a particular file
    await createPullRequest(biff);
    await page
      .context()
      .route("https://github.com/**", (route) => route.fulfill({ body: "GitHub PR" }));
    await page.goto("/pr/example/project/12/f/settings.json");
    await page.locator("[data-biff-focused]").waitFor();

    // When the reader uses the go-to-GitHub shortcut
    const opened = page.context().waitForEvent("page");
    await page.keyboard.press("g");
    await page.keyboard.press("g");
    const github = await opened;

    // Then the original PR opens without the file suffix
    await expect(github).toHaveURL("https://github.com/example/project/pull/12");
  });

  test("a retained follow-up query does not override the file URL", async ({ page, biff }) => {
    // Given a follow-up in a different file from the explicitly selected file
    await createPullRequest(biff);
    const comment = await biff.fakes.comments.create.mutate({
      alias,
      author: "reviewer",
      body: "Should drafts be nullable?",
      path: "schema/review.graphql",
      line: 6,
    });
    await loadReview(biff);
    await biff.api.pr.conversation.query({ pr, refresh: true });
    await biff.api.review.setFollowUp.mutate({
      review: pr,
      enabled: true,
      target: { type: "thread", id: `github:${comment.id}` },
    });

    // When the file URL opens with that retained query
    const conversation = page.waitForResponse((response) =>
      response.url().includes("/api/trpc/pr.conversation"),
    );
    await page.goto("/pr/example/project/12/f/settings.json?followUp=first");
    await expect(page.getByRole("button", { name: "Follow-ups (1)", exact: true })).toBeVisible();
    await conversation;

    // Then the explicit file remains selected
    await expect(page.getByLabel("Current file")).toHaveText("settings.json");
  });

  test("a line URL past the end of the file reports that the line is outside the diff", async ({
    page,
    biff,
  }) => {
    // Given a three-line file with one changed line
    await createWorkingCopy(biff, { "short.txt": { before: "a\nb\nc\n", after: "a\nB\nc\n" } });
    // When a URL names a line the file doesn't have
    await page.goto("/workspaces/project/f/short.txt#R99");
    // Then the viewer explains why it can't select that line
    await expect(
      page
        .getByRole("alert")
        .filter({ hasText: "That line is outside the context included in this diff." }),
    ).toBeVisible();
  });
});

const alias = "example/project/12";
const pr = { repo: "example/project", number: 12 };

/** PR 12's first commit; its second commit is the PR's head. */
const first = "b".repeat(40);

/** `demo.diff`, whose files are `src/reviews.ts`, `schema/review.graphql` and `settings.json`. */
const demoPatch = readFileSync(new URL("../../fixtures/demo.diff", import.meta.url), "utf8");
const demoFiles = filesFromPatch(demoPatch);

/** Register the `project` working copy, whose change edits `files`, with an optional parent commit. */
async function createWorkingCopy(
  biff: Biff,
  files: Record<string, FileChange>,
  parent?: { files: Record<string, FileChange> },
): Promise<void> {
  await biff.fakes.workingCopies.create.mutate({ id: "project", files, ...(parent && { parent }) });
}

/**
 * Open my PR 12, "Improve the viewer", with two commits that each change the demo files.
 *
 * The first commit is `b…b`, and a push adds the head `a…a`.
 */
async function createPullRequest(biff: Biff): Promise<void> {
  await biff.fakes.pullRequests.create.mutate({
    alias,
    title: "Improve the viewer",
    author: "reviewer",
    head: first,
    base: "c".repeat(40),
    files: demoFiles,
  });
  await biff.fakes.pushes.create.mutate({ alias, head: "a".repeat(40), files: demoFiles });
}

/** Have Biff read both inbox tabs from GitHub, as its background poll does, and wait for both. */
async function syncInbox(biff: Biff): Promise<void> {
  for (const tab of ["authored", "requested"] as const) {
    await biff.api.inbox.refresh.mutate({ tab });
    await expect
      .poll(async () => (await biff.api.inbox.list.query({ tab })).refreshing)
      .toBe(false);
  }
}

/** Load PR 12 as the reader's browser would, and wait until the server has classified its diff. */
async function loadReview(biff: Biff): Promise<void> {
  await biff.api.pr.openDiff.query({ pr });
  await expect
    .poll(async () => (await biff.api.review.reconciliation.query({ review: pr })).state)
    .toBe("ready");
}

/** Approve every hunk in one file at PR 12's head, as pressing Space through it does. */
async function approveFile(biff: Biff, path: string): Promise<void> {
  await loadReview(biff);
  const github = await biff.fakes.pullRequests.read.query({ alias });
  const files = parsePatchFiles(github.patch, undefined, true).flatMap((entry) => entry.files);
  const hunks = (await identifyHunks(files)).filter((hunk) => hunk.path === path);
  await biff.api.review.saveApprovals.mutate({
    review: pr,
    head: github.activity.head,
    changes: hunks.map((hunk) => ({
      identity: {
        path: hunk.path,
        hash: hunk.hash,
        oldLine: hunk.oldLine,
        newLine: hunk.newLine,
        duplicate: hunk.duplicate,
      },
      reviewed: true,
    })),
  });
}
