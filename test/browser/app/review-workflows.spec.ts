import { readFile } from "node:fs/promises";
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
  type Route,
} from "@playwright/test";
import type {
  DiscussionComment,
  PullRequestDiff,
  LocalReview,
  ReviewDraft,
} from "../../../src/shared/types";
import type { Discussion } from "../../../src/shared/discussions/discussion";
import type { InboxList } from "../../../src/shared/inbox/inbox";
import { createTwoFilesPatch } from "diff";
import { parsePatchFiles, type FileDiffMetadata } from "@pierre/diffs";
import type { ReviewTimings } from "../../../src/client/viewer/diffMetrics";
import {
  anchorComment,
  commentHunks,
  followComment,
} from "../../../src/shared/discussions/commentHunks";
import {
  cachedRead,
  fakeApi,
  fakeState,
  holdUntil,
  serveContents,
  type ApiHandlers,
  type FakeState,
} from "../fixtures/fakeApi";

const head = "a".repeat(40);
const previous = "b".repeat(40);
interface FixtureState {
  patch: string;
  empty: boolean;
  inline: DiscussionComment[];
  rejectInline: boolean;
  prHead?: string;
  draft?: ReviewDraft;
  discarded?: Set<string>;
  rejectDraft?: boolean;
  rejectAnchor?: boolean;
}

test.describe("integration", () => {
  // Each test builds its own context and fixture state, so tests can spread across workers and CI shards.
  test.describe.configure({ mode: "parallel" });

  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let state: FixtureState;
  let fake: FakeState;
  let api: ApiHandlers;
  const url = "http://127.0.0.1:5173";

  // Playwright's webServer runs Vite; each test opens its own context in the worker's browser.
  test.beforeAll(({ browser: shared }) => {
    browser = shared;
  });
  test.beforeEach(async () => {
    state = {
      patch: await readFile(new URL("../../fixtures/demo.diff", import.meta.url), "utf8"),
      empty: false,
      inline: [],
      rejectInline: false,
    };
    context = await browser.newContext({
      viewport: { width: 1600, height: 1100 },
      reducedMotion: "reduce",
    });
    await context.route("**/api/**", (route) => fixtureResponse(route));
    fake = fakeState();
    api = await fakeApi(
      context,
      {
        "pr.conversation": () =>
          cachedRead({ viewer: "reviewer", comments: [], inline: state.inline, reviews: [] }),
      },
      fake,
    );
    // Source for any file in the fixture patch, as the server reads it from GitHub or the working copy.
    serveContents(api, (path) => {
      const sources = patchSources(state.patch, path);
      if (!sources) throw new Error("File is not in the fixture patch");
      return sources;
    });
    Object.assign(api, {
      "pr.review": (input) => pullRequestReview(state, input.commit),
      "workspaces.review": () => localReview(state),
      // Reads that every review makes; empty answers keep unrelated failures out of Activity.
      "review.symbols": (input) => ({
        symbols: [],
        completed: input.files.length,
        total: input.files.length,
        state: "complete",
        errors: [],
      }),
      "workspaces.list": () => [{ id: "project", name: "project", path: "/repositories/project" }],
      "inbox.list": () => inboxList(),
      "inbox.refresh": () => inboxList(),
      "pr.reviewDraft": () => reviewDraft(state),
      "pr.saveReviewDraft": (input) => reviewDraft(state, input),
      "pr.reanchorThread": (input) => {
        if (state.rejectAnchor) throw new Error("Anchor save rejected");
        const comment = state.inline.find((entry) => entry.id === input.githubId)!;
        // Like the server, reject a move from a tab that has not seen the current attachment.
        const existing = comment.biffAttachment;
        if (
          !existing ||
          existing.path !== input.expected.path ||
          existing.side !== input.expected.side ||
          existing.line !== input.expected.line ||
          existing.commitId !== input.expected.commitId ||
          existing.baseCommitId !== input.expected.baseCommitId
        )
          throw new Error(
            "This thread's attachment changed in another tab. Reload before moving it.",
          );
        comment.biffAttachment = {
          path: input.path,
          side: input.side,
          line: input.line,
          commitId: input.commitId,
          baseCommitId: input.baseCommitId,
          matched: true,
        };
        return comment.biffAttachment;
      },
      "pr.postInlineComment": (input) => {
        if (state.rejectInline) throw new Error("GitHub rejected this line comment");
        acknowledgeDraft(state, { commitId: input.commitId, body: "", comments: [input.comment] });
        return {
          ...input.comment,
          id: 99,
          user: { login: "reviewer" },
          html_url: "",
        };
      },
      // Flagging a hunk also approves it, as the server does in one durable operation.
    } satisfies Partial<ApiHandlers>);
    page = await context.newPage();
  });
  test.afterEach(async () => {
    await context.close();
  });

  test("publishing a local thread replaces its unpublished label with a GitHub receipt", async () => {
    // Given a PR with an unpublished local note
    localDiscussionFixture(api);
    await page.goto(`${url}/pr/example/project/12`);
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page.locator(".file-comment-thread").first().click();
    await expect(
      page.getByRole("dialog").getByText("Local", { exact: true }).first(),
    ).toBeVisible();

    // When the user explicitly publishes the saved thread
    await page.getByRole("button", { name: "Publish to PR", exact: true }).click();

    // Then the publication status links to the actual GitHub comment
    await expect(
      page.getByRole("dialog").getByRole("link", { name: "GitHub", exact: true }).first(),
    ).toHaveAttribute("href", "https://github.com/example/project/pull/12#discussion_r99");
  });

  test("a local reply to a published thread is explicitly labeled unpublished", async () => {
    // Given a local thread whose root has been published
    localDiscussionFixture(api);
    await page.goto(`${url}/pr/example/project/12`);
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page.locator(".file-comment-thread").first().click();
    await page.getByRole("button", { name: "Publish to PR", exact: true }).click();
    await expect(
      page.getByRole("dialog").getByRole("link", { name: "GitHub", exact: true }).first(),
    ).toBeVisible();

    // When another reply is saved only in Biff
    await page
      .getByRole("textbox", { name: "Thread reply", exact: true })
      .fill("This reply is still local.");
    await page.getByRole("button", { name: "Save locally", exact: true }).click();
    await expect(page.locator(".comment-detail")).toHaveCount(0);
    await page.locator(".file-comment-thread").first().click();

    // Then that reply has its own unpublished badge despite the published root
    await expect(
      page
        .getByRole("dialog")
        .locator("article")
        .filter({ hasText: "This reply is still local." })
        .getByText("Local", { exact: true }),
    ).toBeVisible();
  });
  test("unvisited files do not spend time highlighting", async () => {
    // Given a review containing two files, with only the first open
    state.patch = hunkProgressPatch();
    await page.goto(`${url}/workspaces/project`);
    await page.locator("[data-biff-focused]").waitFor();

    // When the visible file has finished its first paint
    await expect
      .poll(async () =>
        (await diffTimingSnapshot(page))
          .flatMap((review) => review.samples)
          .some((sample) => sample.phase === "file switch to paint opportunity (inclusive)"),
      )
      .toBe(true);

    // Then highlighting work belongs only to the file the reader opened
    const samples = (await diffTimingSnapshot(page)).flatMap((review) => review.samples);
    expect(
      samples.filter(
        (sample) =>
          sample.file === "second.ts" && sample.phase === "highlight pipeline (inclusive)",
      ),
    ).toEqual([]);
  });

  test("large file switches expose DOM and layout work separately from highlighting", async () => {
    // Given a large diff with many separated hunks
    const oldSource = Array.from(
      { length: 1200 },
      (_, index) =>
        `export const item${index} = { amount: ${index}, description: "Item ${index}" };\n`,
    ).join("");
    const newSource = oldSource
      .split("\n")
      .map((line, index) =>
        index % 16 === 0 ? line.replace(`amount: ${index}`, `amount: ${index + 1}`) : line,
      )
      .join("\n");
    state.patch =
      createTwoFilesPatch("large.ts", "large.ts", oldSource, newSource) +
      createTwoFilesPatch("/dev/null", "neighbor.ts", "", "export const neighbor = 1;\n");
    await page.goto(`${url}/workspaces/project`);
    await page.locator("[data-biff-focused]").waitFor();
    const before = (await diffTimingSnapshot(page)).at(-1)!.samples.length;

    // When navigating away and returning to the large file
    await page.keyboard.press("l");
    await page
      .locator("[data-biff-focused]")
      .filter({ hasText: "export const neighbor" })
      .waitFor();
    await page.keyboard.press("h");
    await page.locator('.file-stage[aria-busy="false"]').waitFor();
    await expect
      .poll(async () =>
        (await diffTimingSnapshot(page))
          .at(-1)!
          .samples.slice(before)
          .some(
            (sample) =>
              sample.file === "large.ts" &&
              sample.phase === "file switch to paint opportunity (inclusive)",
          ),
      )
      .toBe(true);

    // Then diagnostics distinguish highlighting from the other switch stages
    const phases = new Set(
      (await diffTimingSnapshot(page))
        .at(-1)!
        .samples.slice(before)
        .filter((sample) => sample.file === "large.ts")
        .map((sample) => sample.phase),
    );
    // Deletion folding happens while projecting rows, so it has no separate post-render phase (accc397).
    const required = [
      "highlight pipeline (inclusive)",
      "DOM commit (inclusive)",
      "HTML serialization",
      "renderer manager setup",
      "renderer render (inclusive)",
      "review and follow-up markers",
      "moved-line markers",
      "comment markers",
      "search painting",
      "scroll and layout (inclusive)",
      "selected-row layout read",
      "file-start layout reads",
      "file ready latency (inclusive)",
      "file switch to paint opportunity (inclusive)",
    ];
    expect([...phases].filter((phase) => required.includes(phase)).sort()).toEqual(
      [...required].sort(),
    );
  });

  test("slide diagnostics distinguish transition preparation from incoming animation playback", async () => {
    // Given normal motion and two prepared files
    await page.emulateMedia({ reducedMotion: "no-preference" });
    state.patch = hunkProgressPatch();
    await page.goto(`${url}/workspaces/project`);
    await page.locator("[data-biff-focused]").waitFor();

    // When the next file slides into view
    await page.keyboard.press("l");
    await page.locator("[data-biff-focused]").filter({ hasText: "function secondA()" }).waitFor();
    await page.locator("[data-file-snapshot]").waitFor({ state: "detached" });

    // Then transition preparation belongs to the outgoing file and playback to the incoming file
    await expect
      .poll(async () =>
        (await diffTimingSnapshot(page))
          .flatMap((review) => review.samples)
          .some((sample) => sample.phase === "file slide playback"),
      )
      .toBe(true);
    const samples = (await diffTimingSnapshot(page))
      .flatMap((review) => review.samples)
      .filter(
        (sample) =>
          sample.phase === "file transition preparation" || sample.phase === "file slide playback",
      );
    expect(samples).toMatchObject([
      { file: "first.ts", phase: "file transition preparation", durationMs: expect.any(Number) },
      { file: "second.ts", phase: "file slide playback", durationMs: expect.any(Number) },
    ]);
  });

  test("published-thread re-anchoring moves its Biff marker before the save completes", async () => {
    // Given a published thread and a held Biff attachment write
    state.inline = [
      {
        ...inlineComment(42, "A published question."),
        biffAttachment: {
          path: "src/reviews.ts",
          line: 3,
          side: "RIGHT",
          commitId: head,
          baseCommitId: previous,
          matched: false,
        },
      },
    ];
    await page.goto(`${url}/pr/example/project/12`);
    const held = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const reanchor = api["pr.reanchorThread"];
    api["pr.reanchorThread"] = async (input) => {
      started.resolve();
      await held.promise;
      return reanchor(input);
    };

    try {
      // When choosing a new location without editing the published GitHub comment
      await page.getByRole("button", { name: "Review comments", exact: true }).click();
      await page
        .locator(".file-comment-thread")
        .filter({ hasText: "A published question." })
        .click();
      await page.getByRole("button", { name: "Choose new line", exact: true }).click();
      await page
        .locator('[data-content] > [data-line="8"][data-line-type="change-addition"]')
        .click();
      await page.keyboard.press("c");
      await page.getByRole("button", { name: "Attach thread here", exact: true }).click();
      await started.promise;

      // Then the marker moves immediately, without waiting for the held request
      await expect(
        page.getByRole("button", { name: "1 comment on line 8", exact: true }),
      ).toBeVisible();
    } finally {
      held.resolve();
    }
  });

  test("failed published-thread placement keeps it unmatched and supports retry", async () => {
    // Given a published thread whose Biff attachment write will fail
    state.inline = [
      {
        ...inlineComment(42, "A published question."),
        biffAttachment: {
          path: "src/reviews.ts",
          line: 3,
          side: "RIGHT",
          commitId: head,
          baseCommitId: previous,
          matched: false,
        },
      },
    ];
    state.rejectAnchor = true;
    await page.goto(`${url}/pr/example/project/12`);

    // When the new attachment fails, then its persistent retry succeeds
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page.locator(".file-comment-thread").filter({ hasText: "A published question." }).click();
    await page.getByRole("button", { name: "Choose new line", exact: true }).click();
    await page
      .locator('[data-content] > [data-line="8"][data-line-type="change-addition"]')
      .click();
    await page.keyboard.press("c");
    await page.getByRole("button", { name: "Attach thread here", exact: true }).click();
    await activityFailure(page, "Anchor save rejected");
    await page
      .getByRole("button", { name: "1 comment on line 8", exact: true })
      .waitFor({ state: "detached" });
    state.rejectAnchor = false;
    await retryInActivity(page);

    // Then the original GitHub thread appears at the newly acknowledged Biff location
    await expect(
      page.getByRole("button", { name: "1 comment on line 8", exact: true }),
    ).toBeVisible();
  });

  test("matched published threads have no manual placement control", async () => {
    // Given a published thread attached to the current hunk
    state.inline = [
      {
        ...inlineComment(42, "Already attached."),
        biffAttachment: {
          path: "src/reviews.ts",
          line: 3,
          side: "RIGHT",
          commitId: head,
          baseCommitId: previous,
          matched: true,
        },
      },
    ];
    await page.goto(`${url}/pr/example/project/12`);

    // When opening its inline thread
    await commentBadge(page).click();
    await page.getByRole("dialog", { name: "Comment thread", exact: true }).waitFor();

    // Then the published thread does not ask the reader to place it again
    await expect(page.getByRole("button", { name: "Choose new line", exact: true })).toHaveCount(0);
  });

  test("a retry after a lost response saves a local comment once", async () => {
    // Given the server saves the next local comment but its response is lost
    const create = api["review.createThread"];
    let saved: Discussion | undefined;
    let lose = true;
    api["review.createThread"] = async (input) => {
      saved = await create(input);
      if (lose) {
        lose = false;
        throw new Error("Response lost");
      }
      return saved;
    };
    await page.goto(`${url}/pr/example/project/12`);
    await composeComment(page);
    await page.getByLabel("Inline comment", { exact: true }).fill("Save this once.");
    await page.getByRole("button", { name: "Save locally", exact: true }).click();
    await activityFailure(page, "Response lost");

    // When the reader retries from Activity
    await retryInActivity(page);
    await expect(page.getByLabel("Inline comment", { exact: true })).toBeHidden();

    // Then the server holds the comment once
    expect(
      saved?.threads.flatMap((thread) =>
        thread.messages.filter((message) => message.body === "Save this once."),
      ).length,
    ).toEqual(1);
  });

  test("a local message can't be edited while its thread is publishing", async () => {
    // Given a PR with an unpublished local note
    localDiscussionFixture(api);
    // And GitHub holds the publication
    const held = Promise.withResolvers<void>();
    holdUntil(api, "review.publishThread", held.promise);
    await page.goto(`${url}/pr/example/project/12`);
    await page.getByRole("button", { name: "Review comments", exact: true }).click();
    await page.locator(".file-comment-thread").first().click();

    // When the reader publishes the thread
    await page.getByRole("button", { name: "Publish to PR", exact: true }).click();

    // Then its message can't be edited until the publication finishes
    try {
      await expect(
        page.getByRole("dialog").getByRole("button", { name: "Edit", exact: true }),
      ).toBeDisabled();
    } finally {
      held.resolve();
    }
  });
});

/** Read the same diagnostic buffer that Settings exports, without changing app state. */
async function diffTimingSnapshot(page: Page): Promise<ReviewTimings[]> {
  return page.evaluate(async () => {
    const path = "/src/client/viewer/diffMetrics.ts";
    const module: { diffMetrics: { snapshot(): ReviewTimings[] } } = await import(path);
    return module.diffMetrics.snapshot();
  });
}

/** Put multiple semantic hunks inside each native Git hunk so picker counts match review stops. */
function hunkProgressPatch(): string {
  return (
    createTwoFilesPatch(
      "/dev/null",
      "first.ts",
      "",
      "function firstA() {}\n\nfunction firstB() {}\n",
    ) +
    createTwoFilesPatch(
      "/dev/null",
      "second.ts",
      "",
      "function secondA() {}\n\nfunction secondB() {}\n\nfunction secondC() {}\n",
    )
  );
}

/** Select the demo's added line before invoking the comment shortcut. */
async function composeComment(page: Page): Promise<void> {
  await page.locator('[data-content] > [data-line-index="3,2"]').click();
  await page.keyboard.press("c");
}

/** Locate the line's count regardless of whether its messages have been read. */
function commentBadge(page: Page) {
  return page.getByRole("button", { name: /^\d+ (unread )?comments? on line 3$/ });
}

/** Supply explicit per-message publication state for browser label/action coverage. */
function localDiscussionFixture(api: ApiHandlers): void {
  const discussion: Discussion = {
    identity: { id: "local-fixture", pr: "example/project/12", closed: false },
    version: 0,
    threads: [
      {
        id: "local-thread",
        resolved: false,
        humanSequence: 1,
        anchor: {
          path: "src/reviews.ts",
          side: "RIGHT",
          line: 3,
          endLine: 3,
          commitId: head,
          baseCommitId: previous,
          excerpt: "review code",
        },
        messages: [
          {
            id: "local-message",
            author: "user",
            body: "A private review note.",
            createdAt: "2026-10-17T00:00:00Z",
            sequence: 1,
          },
        ],
      },
    ],
  };
  const thread = discussion.threads[0];
  api["review.discussion"] = () => discussion;
  api["review.discussionUpdates"] = () => [discussion];
  api["review.publishThread"] = () => {
    thread.messages[0].published = {
      pr: "example/project/12",
      id: 99,
      url: "https://github.com/example/project/pull/12#discussion_r99",
      publishedAt: "2026-10-17T00:00:00Z",
    };
    discussion.version++;
    return discussion;
  };
  api["review.replyToThread"] = (input) => {
    thread.messages.push({
      id: "local-reply",
      author: "user",
      body: input.body,
      createdAt: "2026-10-17T00:00:01Z",
      sequence: 2,
    });
    discussion.version++;
    return discussion;
  };
}

/** Build a published comment at a real coordinate in the demo patch. */
function inlineComment(id: number, body: string): DiscussionComment {
  return {
    id,
    body,
    user: { login: "reviewer" },
    html_url: `https://github.com/example/project/pull/12#discussion_r${id}`,
    path: "src/reviews.ts",
    line: 3,
    side: "RIGHT",
  };
}

/**
 * Read or save the review draft like the server: stale versions are rejected, imports add without
 * replacing saved text, and comments follow their hunks to the PR's current head.
 */
async function reviewDraft(state: FixtureState, update?: ReviewDraft): Promise<ReviewDraft> {
  state.draft ??= { commitId: state.prHead ?? head, version: 0, body: "", comments: [] };
  const hunks = await commentHunks(state.patch);
  if (update) {
    if (state.rejectDraft) throw new Error("Draft save rejected");
    // Like the server, a save older than the stored one changes nothing.
    if ((update.version ?? 0) >= (state.draft.version ?? 0)) {
      const comments = update.comments
        .filter((comment) => !state.discarded?.has(comment.id!))
        .map((comment) => {
          const existing = state.draft!.comments.find((entry) => entry.id === comment.id);
          if (existing && !comment.reanchor) return { ...existing, body: comment.body };
          return comment.commitId === (state.prHead ?? head)
            ? anchorComment(hunks, comment)
            : comment;
        });
      state.draft = {
        commitId: update.commitId,
        version: update.version,
        body: update.body,
        comments,
      };
    }
  }
  state.draft.comments = state.draft.comments.map((comment) => {
    const followed = followComment(hunks, comment);
    return followed
      ? {
          ...followed,
          commitId: state.prHead ?? head,
          baseCommitId: previous,
          needsReanchoring: false,
        }
      : { ...comment, needsReanchoring: true };
  });
  return state.draft;
}

/** The reviewer's queue: one PR requesting their review. */
function inboxList(): InboxList {
  return {
    updatedAt: Date.now(),
    refreshing: false,
    truncated: false,
    prs: [
      {
        id: "example/project/12",
        number: 12,
        title: "Improve the viewer",
        url: "https://github.com/example/project/pull/12",
        repository: { nameWithOwner: "example/project" },
        author: { login: "reviewer" },
        isDraft: false,
        updatedAt: "2026-10-15T00:00:00Z",
        personal: { archived: false, restoredUntil: 0, snoozeUntil: 0 },
        unread: false,
        needsReview: true,
        followUpCount: 0,
      },
    ],
  };
}

/** Fail any plain HTTP request the fixture does not expect; browser tests never post to a real PR. */
async function fixtureResponse(route: Route) {
  await route.fulfill({
    status: 404,
    contentType: "application/json",
    body: JSON.stringify({
      error: `Unknown fixture route ${new URL(route.request().url()).pathname}`,
    }),
  });
}

/** The project working copy's review of the fixture patch. */
function localReview(state: FixtureState): LocalReview {
  const revision = {
    commit_id: head,
    change_id: "qwertyui",
    description: "Update project",
    author: { name: "Reviewer", email: "reviewer@example.com", timestamp: "2026-10-15T00:00:00Z" },
  };
  return {
    workspace: { id: "project", name: "project", path: "/repositories/project" },
    revisions: [revision],
    selected: revision,
    patch: state.empty ? "" : state.patch,
  };
}

/** PR 12's review of the fixture patch, for all changes unless `commit` names one. */
async function pullRequestReview(
  state: FixtureState,
  commit: string | undefined,
): Promise<PullRequestDiff> {
  return {
    pr: {
      number: 12,
      title: "Improve the viewer",
      body: "A useful change.",
      html_url: "https://github.com/example/project/pull/12",
      state: "open",
      draft: false,
      user: { login: "reviewer" },
      head: { sha: state.prHead ?? head, ref: "feature" },
      base: { sha: previous, ref: "main" },
    },
    commits: [
      {
        sha: previous,
        commit: { message: "First commit", author: { name: "Reviewer", date: "2026-10-15" } },
      },
      {
        sha: head,
        commit: { message: "Second commit", author: { name: "Reviewer", date: "2026-10-15" } },
      },
    ],
    patch: state.patch,
    commit: commit || "all",
  };
}

/** The fixture models acknowledgement of the sent text, not a blanket clear of the current editor. */
function acknowledgeDraft(state: FixtureState, sent: ReviewDraft) {
  if (!state.draft) return;
  if (state.draft.body === sent.body) state.draft.body = "";
  // Like the server, a comment whose text changed since it was sent stays in the draft.
  const published = state.draft.comments.filter((comment) =>
    sent.comments.some((entry) => entry.id === comment.id && entry.body === comment.body),
  );
  state.draft.comments = state.draft.comments.filter((comment) => !published.includes(comment));
  state.draft.version = (state.draft.version ?? 0) + 1;
  for (const comment of published) (state.discarded ??= new Set()).add(comment.id!);
}

/** Background failures report in Activity, which keeps its entries in the DOM while the panel is closed. */
function activityFailure(page: Page, text?: string) {
  const failures = page.locator(".activity-panel .activity-failure");
  return (text ? failures.filter({ hasText: text }) : failures)
    .first()
    .waitFor({ state: "attached" });
}

/** Retry the failed operation from Activity, where background failures offer their Retry action. */
async function retryInActivity(page: Page) {
  await page
    .getByRole("button", { name: /Activity: .*attention/ })
    .first()
    .click();
  await page
    .getByRole("dialog", { name: "Activity" })
    .getByRole("button", { name: "Retry", exact: true })
    .click();
}

/** Serve full sources that agree with the fixture patch, so loading source never fails in the background. */
function patchSources(patch: string, path: string) {
  const file = parsePatchFiles(patch, undefined, true)
    .flatMap((entry) => entry.files)
    .find((entry) => entry.name === path);
  if (!file) return;
  return {
    oldFile: { name: file.prevName ?? file.name, contents: patchSide(file, "deletion") },
    newFile: { name: file.name, contents: patchSide(file, "addition") },
  };
}

/**
 * Rebuild one side of a file from its hunks.
 *
 * The patch does not say what lies between hunks, so those lines are blank. That keeps every hunk at its
 * own line numbers; the file ends where its last hunk ends.
 */
function patchSide(file: FileDiffMetadata, side: "deletion" | "addition"): string {
  const lines: string[] = [];
  for (const section of file.hunks) {
    while (lines.length < section[`${side}Start`] - 1) lines.push("\n");
    lines.push(
      ...file[`${side}Lines`].slice(
        section[`${side}LineIndex`],
        section[`${side}LineIndex`] + section[`${side}Count`],
      ),
    );
  }
  return lines.join("");
}
