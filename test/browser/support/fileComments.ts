import type { Page } from "@playwright/test";
import { parsePatchFiles } from "@pierre/diffs";
import { identifyHunks } from "../../../src/shared/diffs/hunkIdentity";
import type { FileChange } from "../../fakes/FakeWorkingCopyProvider";
import type { CommentInput } from "../../support/testRouter";
import { expect, type Biff } from "./server";

export const alias = "example/repo/1";
const pr = { repo: "example/repo", number: 1 };

/** Each file's one-line change from `old value` to `new value`. */
const defaultFiles: Record<string, FileChange> = {
  "src/example.ts": { before: "old value\n", after: "new value\n" },
  "src/other.ts": { before: "old value\n", after: "new value\n" },
};

/** The GitHub IDs of the spec's discussion comments; each root also starts a review thread. */
interface Discussions {
  current: number;
  orphaned: number;
  reply: number;
  missing: number;
  other: number;
}

/** What a test changes about the review: its files or diff, and fields of each discussion comment. */
interface ReviewOptions {
  files?: Record<string, FileChange>;
  /** A hand-written diff, for shapes `files` can't express, such as a rename or a mode change. */
  patch?: string;
  comments?: Partial<Record<keyof Discussions, Partial<CommentInput>>>;
}

/**
 * Open my PR 1 with its discussions, and wait for the viewer to focus a line.
 *
 * The PR is the reader's own, so every comment by someone else starts unread.
 */
export async function openReview(
  page: Page,
  biff: Biff,
  options: ReviewOptions = {},
): Promise<Discussions> {
  const ids = await createReview(biff, options);
  await openPage(page);
  return ids;
}

/**
 * Create my PR 1 and five comments on GitHub, in this order:
 *
 * - alice's current comment on `src/example.ts` line 1
 * - bob's outdated comment, once on line 1 of the same file
 * - alice's reply to bob's outdated comment
 * - bob's outdated comment on `src/removed.ts`, a file missing from the diff
 * - alice's current comment on `src/other.ts` line 1
 */
export async function createReview(biff: Biff, options: ReviewOptions = {}): Promise<Discussions> {
  await biff.fakes.pullRequests.create.mutate({
    alias,
    title: "File comments fixture",
    author: "reviewer",
    files: options.files ?? defaultFiles,
    ...(options.patch === undefined ? {} : { patch: options.patch }),
  });
  const changes = options.comments ?? {};
  const current = await comment(biff, {
    author: "alice",
    body: "Current discussion",
    path: "src/example.ts",
    line: 1,
    ...changes.current,
  });
  const orphaned = await comment(biff, {
    author: "bob",
    body: "Orphaned discussion",
    path: "src/example.ts",
    originalLine: 1,
    ...changes.orphaned,
  });
  const reply = await comment(biff, {
    author: "alice",
    body: "An older reply",
    inReplyTo: orphaned,
    ...changes.reply,
  });
  const missing = await comment(biff, {
    author: "bob",
    body: "Discussion on a missing file",
    path: "src/removed.ts",
    originalLine: 50,
    ...changes.missing,
  });
  const other = await comment(biff, {
    author: "alice",
    body: "Other file discussion",
    path: "src/other.ts",
    line: 1,
    ...changes.other,
  });
  return { current, orphaned, reply, missing, other };
}

/** Add a comment to PR 1 on GitHub, and return its ID. */
async function comment(biff: Biff, fields: Omit<CommentInput, "alias">): Promise<number> {
  return (await biff.fakes.comments.create.mutate({ alias, ...fields })).id;
}

/** Open PR 1 and wait for the comments button and a focused line. */
export async function openPage(page: Page): Promise<void> {
  await page.goto("/pr/example/repo/1");
  await page.getByRole("button", { name: /^File comments \(/ }).waitFor();
  await page.locator("[data-biff-focused]").waitFor();
}

/** Mark a review thread resolved on GitHub, by its root comment's ID. */
export async function resolveOnGitHub(biff: Biff, root: number): Promise<void> {
  await biff.fakes.threads.update.mutate({ alias, root, resolved: true });
}

/** Whether GitHub has the review thread resolved, by its root comment's ID. */
export async function resolvedOnGitHub(biff: Biff, root: number): Promise<boolean | undefined> {
  const github = await biff.fakes.pullRequests.read.query({ alias });
  return github.threads.find((thread) => thread.comments.nodes[0]?.databaseId === root)?.isResolved;
}

/** GitHub's ID for a root comment's review thread. `pr.resolveThread` sends it. */
export function threadId(root: number): string {
  return `PRRT_${root}`;
}

/**
 * Save the reader's approval of the hunk at `newLine` in each matching file, as pressing Space does.
 *
 * The server classifies the PR's diff first, as it does when the reader opens it.
 */
export async function approveHunk(biff: Biff, newLine: number, path?: string): Promise<void> {
  await loadReview(biff);
  const github = await biff.fakes.pullRequests.read.query({ alias });
  const files = parsePatchFiles(github.patch, undefined, true).flatMap((entry) => entry.files);
  const hunks = (await identifyHunks(files)).filter(
    (hunk) => hunk.newLine === newLine && (path === undefined || hunk.path === path),
  );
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

/** Load PR 1 as the reader's browser would, and wait until the server has classified its diff. */
async function loadReview(biff: Biff): Promise<void> {
  await biff.api.pr.openDiff.query({ pr });
  await expect
    .poll(async () => (await biff.api.review.reconciliation.query({ review: pr })).state)
    .toBe("ready");
}

/**
 * A 40-line file whose first line is `first` and 25th is `target`; the rest read `line 2` and so on.
 *
 * With three lines of context, a change to both gives hunks on lines 1–4 and 22–28, so line 18 is
 * in neither.
 */
export function twoHunks(first: string, target: string): string {
  return Array.from({ length: 40 }, (_, index) =>
    index === 0 ? first : index === 24 ? target : `line ${index + 1}`,
  )
    .map((line) => `${line}\n`)
    .join("");
}

/** A 20-line file whose last line is `last`; the rest read `line 1` and so on. */
export function twentyLines(last: string): string {
  return Array.from({ length: 20 }, (_, index) => (index === 19 ? last : `line ${index + 1}`))
    .map((line) => `${line}\n`)
    .join("");
}

/** Focus by identity so reply and resolution tests do not depend on the thread's sorted position. */
export async function focusOrphanedThread(page: Page) {
  await page.locator(".file-comment-thread").filter({ hasText: "Orphaned discussion" }).focus();
}
