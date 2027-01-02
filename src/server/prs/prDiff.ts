import { parsePatchFiles } from "@pierre/diffs";
import {
  forgetFailedReconciliation,
  startReviewReconciliation,
  waitForReviewState,
  type ReconciliationReporter,
} from "../reviews/reconciliationJobs";
import { beginHunkGeneration } from "../reviews/hunkGenerations";
import { readSavedPatch, recordPrHunks } from "../reviews/reconciliation";
import type { Storage } from "../database/storage";
import { queryPullRequestOverview } from "../stores/prStore";
import { queryReviewByAlias } from "../stores/reviewStore";
import { recordPullRequest } from "../reviews/reviews";
import { storeOverview } from "./prs";
import type { Services } from "../daemon/services";
import type { GitHubPatch } from "../github/githubClient";
import { readSinceReview } from "../reviews/sinceReview";
import type { PullRequestDiff } from "../../shared/prs/prs";
import type { PullRequestRef, ReviewId } from "../../shared/reviews/reviews";
import type { SinceReview } from "../../shared/reviews/sinceReview";
import { reviewAlias } from "../../shared/reviews/reviewAliases";

/**
 * Open the patch for one commit. An empty or omitted `commit` selects all changes.
 *
 * All changes come from SQLite, once Biff has synced the newest head and base it knows of. Until
 * then they come from GitHub, like the diff of one commit, and a background job saves them for the
 * next open. `reconciliation: true` tells the browser that the job syncs threads and classifies
 * hunks. The reader doesn't wait for it, because it can download the source of many files.
 *
 * Opening a saved diff also starts a background check for a newer push.
 */
export async function openDiff(
  services: Services,
  pr: PullRequestRef,
  commit?: string,
): Promise<PullRequestDiff> {
  const { repo, number } = pr;
  const alias = reviewAlias(pr);
  const all = !commit || commit === "all";
  const saved = all ? readSavedDiff(services.storage, alias) : undefined;

  const live = saved
    ? undefined
    : await services.github.pullRequestDiff(repo, number, commit || "all");
  const diff = (saved ?? live)!;

  // Recording the commits and head links a local review when its bookmark points to the PR head.
  await recordPullRequest(
    services.storage,
    alias,
    diff.commits.map((commit) => commit.sha),
    diff.pr.state === "closed",
    diff.pr.head.sha,
  );
  if (saved) {
    forgetFailedReconciliation(services.storage, alias);
    // The author may have pushed since Biff last checked. I.e. the reader reloads the page because an
    // agent just pushed. So check now, even if the last check was seconds ago. The page then offers
    // the new commits.
    void services.prSync.refresh(repo, number);
  }
  if (!live || live.commit !== "all") return diff;
  // `readSavedDiff` needs the commits too. Save them here, because the job saves only the hunks when
  // the threads are already at this comparison.
  await services.storage.serialize("review", async () =>
    services.storage.db.transaction(() =>
      storeOverview(services.storage.db, repo, { ...diff.pr, savedCommits: diff.commits }),
    )(),
  );

  const files = parsePatchFiles(diff.patch, undefined, true).flatMap((entry) =>
    entry.files.map((file) => file.name),
  );
  startReviewReconciliation(
    services.storage,
    alias,
    { head: diff.pr.head.sha, base: diff.pr.base.sha },
    files,
    async (reporter) => {
      // Not `refresh`: it also waits for any sync that is still classifying this PR's hunks.
      await services.threadSync.moveThreads(repo, number, live);
      // Saved-state reads wait only for threads to move to this comparison, not for
      // classification, which can download sources for seconds.
      await reporter.sharedReady();
      await recordComparison(services, alias, live, reporter);
    },
  );
  // The job finds the imports too late for this view, where folding them would move the code that
  // the reader is on. So for now, the viewer folds only imports that the patch
  // shows completely.
  return { ...diff, reconciliation: true, importLines: {} };
}

/**
 * The PR's whole diff from SQLite, at the newest head and base that Biff knows.
 *
 * It's undefined when Biff hasn't saved that comparison. I.e. the inbox just learned of a push, and
 * the sync that follows hasn't finished.
 */
function readSavedDiff(storage: Storage, alias: string): PullRequestDiff | undefined {
  const review = queryReviewByAlias(storage.db, alias);
  const overview = queryPullRequestOverview(storage.db, alias);
  if (!review || !overview?.savedCommits) return;
  const { savedCommits: commits, ...pr } = overview;
  const saved = readSavedPatch(storage, review.id, pr.head.sha, pr.base.sha);
  return saved && { pr, commits, commit: "all", ...saved };
}

/** Count the commits after the displayed head, or return null if the PR no longer contains it. */
export async function newCommits(
  services: Services,
  pr: PullRequestRef,
  head: string,
): Promise<number | null> {
  const commits = await services.github.commits(pr.repo, pr.number);
  // GitHub lists the oldest commit first. I.e. with `head` at index 0 of 3 commits, 2 are new.
  // A rebase or an amend gives old commits new IDs. Biff can't tell those from new work, so it
  // gives no count.
  const index = commits.findIndex((commit) => commit.sha === head);
  return index === -1 ? null : commits.length - 1 - index;
}

/** Return hunk labels since the viewer's last submitted review, or an empty comparison for an unknown PR. */
export async function sinceReview(
  services: Services,
  pr: PullRequestRef,
  findReviewId: (alias: string) => Promise<ReviewId | undefined>,
): Promise<SinceReview> {
  const storage = services.storage;
  const alias = reviewAlias(pr);
  // Linking a local review can move the alias while we wait for thread sync.
  await waitForReviewState(storage, alias);
  const viewer = services.viewer;
  const reviewId = await findReviewId(alias);
  return reviewId
    ? readSinceReview(storage.db, reviewId, viewer)
    : { head: null, base: null, hunks: [] };
}

/**
 * Classify and record the PR's hunks for this comparison, retrying when a pass is rejected.
 *
 * Two retries let us start a fresh generation if a reader invalidates a pass by flagging a hunk
 * or linking a local review. Each pass uses the same patch, so retries cannot repair a truncated
 * diff or fetch a new PR head. The reader must refresh in those cases.
 */
async function recordComparison(
  services: Services,
  alias: string,
  review: PullRequestDiff & GitHubPatch,
  reporter: ReconciliationReporter,
): Promise<void> {
  const storage = services.storage;
  for (let attempt = 0; attempt < 3; attempt++) {
    // Look the review up on each pass: linking a local review since the last one moves the PR to another review.
    const reviewId = queryReviewByAlias(storage.db, alias)?.id;
    if (!reviewId) throw new Error("Open the PR in Biff before preparing its files");
    const token = beginHunkGeneration(storage, reviewId, "pr");
    if (
      await recordPrHunks(storage, services.github, alias, services.viewer, review, token, reporter)
    )
      return;
  }
  throw new Error("GitHub's diff was incomplete or the PR changed; refresh the review");
}
