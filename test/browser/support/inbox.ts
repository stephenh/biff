import { parsePatchFiles } from "@pierre/diffs";
import { identifyHunks } from "../../../src/shared/diffs/hunkIdentity";
import type { InboxAction } from "../../../src/shared/prs/inbox/inbox";
import type { PullRequestInput, ReviewInput } from "../../support/testRouter";
import { expect, type Biff } from "./server";

/** A one-line change in `a.ts`, which gives a PR one hunk to flag. */
export const oneChange = { "a.ts": { before: "old\n", after: "new\n" } };

/** When my earlier review was submitted. GitHub dates a new review request now, so the request comes after it. */
export const earlier = "2026-01-01T00:00:00Z";

/** The alias of PR `number` in `example/repo`. */
export function alias(number: number): string {
  return `example/repo/${number}`;
}

/** An ISO time `days` days before now. */
export function daysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

/**
 * Open a PR that the reader wrote, which puts it in My PRs.
 *
 * Each PR gets its own head, such as `0…02` for PR 2, because GitHub serves one diff per base and head.
 */
export async function openMyPullRequest(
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
export async function openTheirPullRequest(
  biff: Biff,
  number: number,
  title: string,
  fields: Partial<PullRequestInput> = {},
): Promise<void> {
  await openMyPullRequest(biff, number, title, { author: "author", ...fields });
}

/** Open someone else's PR that requests the reader's review, which puts it in Needs Review. */
export async function requestMyReview(
  biff: Biff,
  number: number,
  title: string,
  fields: Partial<PullRequestInput> = {},
): Promise<void> {
  await openTheirPullRequest(biff, number, title, { reviewRequested: true, ...fields });
}

/** Submit a review of PR `number` on GitHub. */
export async function review(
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
export async function syncInbox(biff: Biff): Promise<void> {
  for (const tab of ["authored", "requested"] as const) {
    await biff.api.inbox.refresh.mutate({ tab });
    await expect
      .poll(async () => (await biff.api.inbox.list.query({ tab })).refreshing)
      .toBe(false);
  }
}

/** Keep PR `number` in the inbox, as opening it by URL does, even when GitHub's searches don't find it. */
export async function track(biff: Biff, number: number): Promise<void> {
  await biff.api.inbox.track.mutate({ pr: { repo: "example/repo", number } });
}

/** Archive, snooze or restore PR `number`, as the inbox's buttons do. */
export async function triage(biff: Biff, number: number, change: InboxAction): Promise<void> {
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
export async function flagFirstHunk(biff: Biff, number: number): Promise<void> {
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
export async function pushAfterMyApproval(biff: Biff): Promise<void> {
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
export async function handBackToAuthor(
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
export async function replyToMyComment(biff: Biff, number: number): Promise<void> {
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
