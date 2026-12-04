import type { HunkReconciliation } from "./reconciliation";
import type { Storage } from "./storage";
import { needsPrComparison, recordLatestHunks, type LatestHunk } from "./logicalHunks";
import { parsePatchFiles } from "@pierre/diffs";
import { identifyChanges, identifyMetadata, isImportOnly } from "../shared/changeProgress";
import { importSourceMayHelp, findImportGroups } from "../shared/importGroups";
import { splitSemanticChanges } from "../shared/semanticChanges";
import { isAutoReviewedFile } from "../shared/progress";
import type { GitHubReview } from "../shared/types";
import type { GitHub } from "./github";
import type { ReconciliationReporter } from "./reviewReconciliation";
import { captureHunkTexts } from "../shared/hunkText";
import { needsHunkHistory } from "./hunkHistory";
import { findReview } from "./reviewStore";

/**
 * Classify a complete PR diff, then record its hunks as the latest PR hunks.
 *
 * Classification belongs to canonical hunks. Remote Viewed flags are observed separately, after
 * this succeeds; neither a partial diff nor an outdated fetch can establish current presence.
 * Returns false when the diff is incomplete, the PR moved, or a newer reconciliation superseded the token.
 */
export async function recordPrHunks(
  storage: Storage,
  github: Pick<GitHub, "contents" | "pullRequest">,
  pr: string,
  review: Pick<GitHubReview, "pr" | "patch" | "commit">,
  token: HunkReconciliation,
  reporter?: ReconciliationReporter,
): Promise<boolean> {
  const head = review.pr.head.sha;
  const base = review.pr.base.sha;
  if (review.commit !== "all") return false;
  const reviewId = findReview(storage.db, pr)?.id;
  if (!reviewId) return false;
  if (
    !needsPrComparison(storage, reviewId, head, base) &&
    !needsHunkHistory(storage.db, reviewId, head, base)
  )
    return true;
  const hunks = await classifyPrHunks(github, pr, review, reporter);
  if (!hunks) return false;

  // Import sources take seconds to download; a push in the meantime makes this diff stale.
  const [owner, name, number] = pr.split("/");
  const latest = await github.pullRequest(`${owner}/${name}`, number);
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
export async function classifyPrHunks(
  github: Pick<GitHub, "contents">,
  pr: string,
  review: Pick<GitHubReview, "pr" | "patch" | "commit">,
  reporter?: ReconciliationReporter,
): Promise<LatestHunk[] | undefined> {
  const head = review.pr.head.sha;
  const base = review.pr.base.sha;
  if (review.commit !== "all") return;
  const files = splitSemanticChanges(
    parsePatchFiles(review.patch, undefined, true).flatMap((entry) => entry.files),
  );
  if (review.pr.changed_files === undefined || files.length !== review.pr.changed_files) return;
  const blocks = await identifyChanges(files);
  const metadata = await identifyMetadata(files, head);
  const texts = captureHunkTexts(files, blocks, metadata);
  const [owner, name, number] = pr.split("/");
  const repo = `${owner}/${name}`;
  const groupsByFile: ReturnType<typeof findImportGroups>[] = [];
  let cursor = 0;

  // Bound GitHub traffic while overlapping independent files. Keep results in
  // patch order so request completion order cannot change canonical hunk order.
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(3, files.length) }, () => classifyFiles()),
  );
  const failure = results.find((result) => result.status === "rejected");
  if (failure?.status === "rejected") throw failure.reason;
  const hunks: LatestHunk[] = [];
  for (const [index, file] of files.entries()) {
    const groups = groupsByFile[index];
    const auto = isAutoReviewedFile(file.name);
    for (const block of blocks.filter((block) => block.fileIndex === index))
      hunks.push({
        ...block,
        text: texts.get(block),
        reviewable: !auto && !isImportOnly(block, groups),
      });
    for (const unit of metadata.filter((unit) => unit.path === file.name))
      hunks.push({ ...unit, text: texts.get(unit), reviewable: !auto });
  }
  return hunks;

  /** Share a cursor so each worker starts another file as soon as it is free. */
  async function classifyFiles() {
    while (cursor < files.length) {
      const index = cursor++;
      const file = files[index];
      reporter?.running(file.name);
      const contents = importSourceMayHelp(file)
        ? await github.contents(
            repo,
            number,
            head,
            base,
            file.name,
            file.prevName ?? file.name,
            false,
          )
        : undefined;
      groupsByFile[index] = findImportGroups(file, contents);
      reporter?.ready(file.name);
    }
  }
}
