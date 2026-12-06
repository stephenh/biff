import type { HunkReconciliation } from "../reviews/reconciliation";
import type { Storage } from "../database/storage";
import { needsPrComparison, recordLatestHunks, type LatestHunk } from "./logicalHunks";
import { parsePatchFiles } from "@pierre/diffs";
import { identifyHunks, identifyMetadata, isImportOnly } from "../../shared/diffs/hunkIdentity";
import { importSourceMayHelp, findImportGroups } from "../../shared/diffs/importGroups";
import { splitSemanticChanges } from "../../shared/diffs/semanticChanges";
import { isAutoReviewedFile } from "../../shared/progress/hunkProgress";
import type { PullRequestDiff } from "../../shared/types";
import type { GitHubClient } from "../github/githubClient";
import type { FileSources } from "../pullRequests/fileSources";
import type { ReconciliationReporter } from "../reviews/reviewReconciliation";
import { captureHunkTexts } from "../../shared/diffs/hunkText";
import { queryNeedsHunkHistory } from "./hunkStore";
import { queryReviewByAlias } from "../reviews/reviewStore";
import { parsePrAlias } from "../../shared/reviewAlias";

/**
 * Classify a complete PR diff, then record its hunks as the latest PR hunks.
 *
 * Neither a partial diff nor an outdated fetch can establish current presence.
 * Returns false when the diff is incomplete, the PR moved, or a newer reconciliation superseded the token.
 */
export async function recordPrHunks(
  storage: Storage,
  github: Pick<GitHubClient, "pullRequest">,
  sources: Pick<FileSources, "contents">,
  pr: string,
  review: Pick<PullRequestDiff, "pr" | "patch" | "commit">,
  token: HunkReconciliation,
  reporter?: ReconciliationReporter,
): Promise<boolean> {
  const head = review.pr.head.sha;
  const base = review.pr.base.sha;
  if (review.commit !== "all") return false;
  const reviewId = queryReviewByAlias(storage.db, pr)?.id;
  if (!reviewId) return false;
  if (
    !needsPrComparison(storage, reviewId, head, base) &&
    !queryNeedsHunkHistory(storage.db, reviewId, head, base)
  )
    return true;
  const hunks = await classifyPrHunks(sources, pr, review, reporter);
  if (!hunks) return false;

  // Import sources take seconds to download; a push in the meantime makes this diff stale.
  const { repo, number } = parsePrAlias(pr);
  const latest = await github.pullRequest(repo, number);
  if (latest.head.sha !== head || latest.base.sha !== base) return false;
  return recordLatestHunks(storage, reviewId, hunks, head, "pr", token, base);
}

/**
 * Mark each hunk in a PR diff as reviewable, or not when it is import-only or in an auto-reviewed file.
 *
 * Writes nothing. Downloads full sources only for files whose changed lines might belong to a multiline
 * import. Returns undefined for a single-commit view or a diff GitHub truncated, because recording
 * either one would mark the missing hunks as gone.
 */
async function classifyPrHunks(
  sources: Pick<FileSources, "contents">,
  pr: string,
  review: Pick<PullRequestDiff, "pr" | "patch" | "commit">,
  reporter?: ReconciliationReporter,
): Promise<LatestHunk[] | undefined> {
  const head = review.pr.head.sha;
  const base = review.pr.base.sha;
  if (review.commit !== "all") return;
  const files = splitSemanticChanges(
    parsePatchFiles(review.patch, undefined, true).flatMap((entry) => entry.files),
  );
  if (review.pr.changed_files === undefined || files.length !== review.pr.changed_files) return;
  const hunks = await identifyHunks(files);
  const metadata = await identifyMetadata(files, head);
  const texts = captureHunkTexts(files, hunks, metadata);
  const { repo } = parsePrAlias(pr);
  const groupsByFile: ReturnType<typeof findImportGroups>[] = [];
  let cursor = 0;

  // Bound GitHub traffic while overlapping independent files. Keep results in
  // patch order so request completion order cannot change canonical hunk order.
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(3, files.length) }, () => classifyFiles()),
  );
  const failure = results.find((result) => result.status === "rejected");
  if (failure?.status === "rejected") throw failure.reason;
  const latest: LatestHunk[] = [];
  for (const [index, file] of files.entries()) {
    const groups = groupsByFile[index];
    const auto = isAutoReviewedFile(file.name);
    for (const hunk of hunks.filter((hunk) => hunk.fileIndex === index))
      latest.push({
        ...hunk,
        text: texts.get(hunk),
        reviewable: !auto && !isImportOnly(hunk, groups),
      });
    for (const unit of metadata.filter((unit) => unit.path === file.name))
      latest.push({ ...unit, text: texts.get(unit), reviewable: !auto });
  }
  return latest;

  /** Share a cursor so each worker starts another file as soon as it is free. */
  async function classifyFiles() {
    while (cursor < files.length) {
      const index = cursor++;
      const file = files[index];
      reporter?.running(file.name);
      const contents = importSourceMayHelp(file)
        ? await sources.contents(repo, head, base, file.name, file.prevName ?? file.name, false)
        : undefined;
      groupsByFile[index] = findImportGroups(file, contents);
      reporter?.ready(file.name);
    }
  }
}
