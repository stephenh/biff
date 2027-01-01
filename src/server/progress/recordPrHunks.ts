import type { HunkGeneration } from "./hunkGenerations";
import type { Storage } from "../database/storage";
import { forEachLimited } from "../daemon/commands";
import { needsPrComparison, recordLatestHunks, type LatestHunk } from "./logicalHunks";
import { identifyPatchUnits } from "../../shared/diffs/hunkIdentity";
import { importSourceMayHelp, findImportGroups } from "../../shared/diffs/importGroups";
import { isAutoReviewedFile, isReviewableTextHunk } from "../../shared/progress/hunkProgress";
import type { PullRequestDiff } from "../../shared/pullRequests/pullRequests";
import type { GitHubClient } from "../github/githubClient";
import type { FileSources } from "../pullRequests/fileSources";
import type { ReconciliationReporter } from "../reviews/reconciliationJobs";
import { queryNeedsHunkHistory } from "../stores/logicalHunkStore";
import { queryReviewByAlias } from "../stores/reviewStore";
import { parsePrAlias } from "../../shared/reviews/reviewAliases";
import type { ReviewId } from "../../shared/reviews/reviews";

/**
 * Classify a complete PR diff, then record its hunks as the latest PR hunks.
 *
 * Neither a partial diff nor an outdated fetch can establish current presence. `viewer` is the
 * reader's GitHub login; see `recordLatestHunks`. Returns false when the diff is incomplete, the PR moved, or a newer reconciliation superseded the token.
 */
export async function recordPrHunks(
  storage: Storage,
  github: Pick<GitHubClient, "pullRequest">,
  sources: Pick<FileSources, "contents">,
  pr: string,
  viewer: string,
  review: Pick<PullRequestDiff, "pr" | "patch" | "commit">,
  token: HunkGeneration,
  reporter?: ReconciliationReporter,
): Promise<boolean> {
  const head = review.pr.head.sha;
  const base = review.pr.base.sha;
  if (review.commit !== "all") return false;
  const reviewId = queryReviewByAlias(storage.db, pr)?.id;
  if (!reviewId) return false;
  if (!needsPrHunks(storage, reviewId, head, base)) return true;
  const hunks = await classifyPrHunks(sources, pr, review, reporter);
  if (!hunks) return false;

  // Import sources take seconds to download; a push in the meantime makes this diff stale.
  const { repo, number } = parsePrAlias(pr);
  const latest = await github.pullRequest(repo, number);
  if (latest.head.sha !== head || latest.base.sha !== base) return false;
  return recordLatestHunks(storage, reviewId, hunks, head, "pr", token, base, viewer);
}

/** Whether Biff still has to record the PR's hunks, or their history, for this comparison. */
export function needsPrHunks(
  storage: Storage,
  reviewId: ReviewId,
  head: string,
  base: string,
): boolean {
  return (
    needsPrComparison(storage, reviewId, head, base) ||
    queryNeedsHunkHistory(storage.db, reviewId, head, base)
  );
}

/**
 * Mark each hunk in a PR diff as reviewable, or not when it is import-only or in an auto-reviewed file.
 *
 * Writes nothing. Downloads full sources only for files whose changed lines might belong to a multiline
 * import. Returns undefined for a diff GitHub truncated, because recording it would mark the
 * missing hunks as gone. Pass only the full diff, never a single commit's.
 */
export async function classifyPrHunks(
  sources: Pick<FileSources, "contents">,
  pr: string,
  review: Pick<PullRequestDiff, "pr" | "patch">,
  reporter?: ReconciliationReporter,
): Promise<LatestHunk[] | undefined> {
  const head = review.pr.head.sha;
  const base = review.pr.base.sha;
  const { files, hunks, metadata, texts } = await identifyPatchUnits(review.patch, head);
  if (review.pr.changed_files === undefined || files.length !== review.pr.changed_files) return;
  const { repo } = parsePrAlias(pr);
  const groupsByFile: ReturnType<typeof findImportGroups>[] = [];

  // Bound GitHub traffic while overlapping independent files. Keep results in patch order, so the
  // order the requests finish in can't change the order of the hunks.
  await forEachLimited(files, 3, async (file, index) => {
    reporter?.running(file.name);
    const contents = importSourceMayHelp(file)
      ? await sources.contents(repo, head, base, file.name, file.prevName ?? file.name, false)
      : undefined;
    groupsByFile[index] = findImportGroups(file, contents);
    reporter?.ready(file.name);
  });
  const latest: LatestHunk[] = [];
  for (const [index, file] of files.entries()) {
    for (const hunk of hunks.filter((hunk) => hunk.fileIndex === index))
      latest.push({
        ...hunk,
        text: texts.get(hunk),
        reviewable: isReviewableTextHunk(hunk, groupsByFile),
      });
    for (const unit of metadata.filter((unit) => unit.path === file.name))
      latest.push({ ...unit, text: texts.get(unit), reviewable: !isAutoReviewedFile(file.name) });
  }
  return latest;
}
