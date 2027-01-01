import type { HunkGeneration } from "./hunkGenerations";
import type { Storage } from "../database/storage";
import { forEachLimited } from "../daemon/commands";
import { needsPrComparison, recordLatestHunks, type LatestHunk } from "./logicalHunks";
import { hunkKey, identifyPatchUnits, type HunkIdentity } from "../../shared/diffs/hunkIdentity";
import { hunkLineCounts, renderPatch, type HunkText } from "../../shared/diffs/hunkText";
import { importSourceMayHelp, findImportGroups } from "../../shared/diffs/importGroups";
import { isAutoReviewedFile, isReviewableTextHunk } from "../../shared/reviews/logicalHunks";
import type { PullRequestDiff } from "../../shared/prs/prs";
import type { GitHubClient } from "../github/githubClient";
import type { ReconciliationReporter } from "./reconciliationJobs";
import {
  queryNeedsHunkHistory,
  queryPatchHunks,
  type SavedPatchHunk,
} from "../stores/logicalHunkStore";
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
  github: Pick<GitHubClient, "pullRequest" | "comparison" | "contents">,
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
  const hunks = await classifyPrHunks(github, pr, review, reporter);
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
 * import. Each hunk's text has the unchanged lines around it only when Biff can rebuild this exact
 * patch from the hunks; see `readSavedPatch`. Returns undefined when GitHub
 * truncated the diff, because recording it would mark the missing hunks as gone. Pass only the full diff, never a single commit's.
 */
export async function classifyPrHunks(
  github: Pick<GitHubClient, "comparison" | "contents">,
  pr: string,
  review: Pick<PullRequestDiff, "pr" | "patch">,
  reporter?: ReconciliationReporter,
): Promise<LatestHunk[] | undefined> {
  const head = review.pr.head.sha;
  const base = review.pr.base.sha;
  const units = await identifyPatchUnits(review.patch, head);
  const { files, hunks, metadata, texts } = units;
  if (review.pr.changed_files === undefined || files.length !== review.pr.changed_files) return;
  const { repo } = parsePrAlias(pr);
  const groupsByFile: ReturnType<typeof findImportGroups>[] = [];
  // The reader never reviews an auto-reviewed file's hunks, so its imports don't matter. I.e. 314 of
  // the 333 files that change imports in one large PR are generated.
  const needSource = new Set(
    files.filter((file) => importSourceMayHelp(file) && !isAutoReviewedFile(file.name)),
  );
  const before = needSource.size
    ? (await github.comparison(repo, head, base, false)).before
    : undefined;

  // Bound GitHub traffic while overlapping independent files. Keep results in patch order, so the
  // order the requests finish in can't change the order of the hunks.
  await forEachLimited(files, 3, async (file, index) => {
    reporter?.running(file.name);
    const contents =
      before !== undefined && needSource.has(file)
        ? await github.contents(repo, head, before, file.name, file.prevName ?? file.name)
        : undefined;
    groupsByFile[index] = findImportGroups(file, contents);
    reporter?.ready(file.name);
  });
  const rebuildable = await canRebuild(units, head);
  if (!rebuildable) console.warn(`Could not rebuild the diff of ${pr} at ${head} from its hunks`);
  const latest: LatestHunk[] = [];
  for (const [index, file] of files.entries()) {
    for (const hunk of hunks.filter((hunk) => hunk.fileIndex === index))
      latest.push({
        ...hunk,
        text: savedText(texts.get(hunk)!, rebuildable),
        reviewable: isReviewableTextHunk(hunk, groupsByFile),
      });
    for (const unit of metadata.filter((unit) => unit.path === file.name))
      latest.push({
        ...unit,
        text: savedText(texts.get(unit)!, rebuildable),
        reviewable: !isAutoReviewedFile(file.name),
      });
  }
  return latest;
}

/** A PR's diff as Biff saved it. */
export interface SavedPatch {
  patch: string;
  /** See `PullRequestDiff.importLines`. */
  importLines: Record<string, string[]>;
}

/**
 * Rebuild the PR's patch from `base` to `head` from SQLite, without a GitHub request.
 *
 * It's undefined when the last sync didn't save this comparison, or couldn't rebuild its patch.
 */
export function readSavedPatch(
  storage: Storage,
  reviewId: ReviewId,
  head: string,
  base: string,
): SavedPatch | undefined {
  const hunks = queryPatchHunks(storage.db, reviewId, head, base);
  if (!hunks) return;
  const importLines = new Map<string, string[]>();
  for (const hunk of hunks) {
    // `reviewable` is false for an import-only hunk, and for every hunk in an auto-reviewed file.
    // Keep only the import-only ones.
    if (hunk.reviewable || hunk.kind === "metadata" || isAutoReviewedFile(hunk.path)) continue;
    const lines = importLines.get(hunk.path) ?? [];
    importLines.set(hunk.path, [...lines, ...changedLines(hunk)]);
  }
  return { patch: renderPatch(hunks), importLines: Object.fromEntries(importLines) };
}

/**
 * Whether parsing the patch that Biff rebuilds from these units gives the same units again.
 *
 * Checking before the save means the reader never gets a diff that differs from GitHub's.
 */
async function canRebuild(
  units: Awaited<ReturnType<typeof identifyPatchUnits>>,
  head: string,
): Promise<boolean> {
  const original = describeUnits(units);
  const patch = renderPatch(
    [...units.texts].map((entry) => ({ ...entry[1], path: entry[0].path, kind: entry[0].kind })),
  );
  try {
    return describeUnits(await identifyPatchUnits(patch, head)) === original;
  } catch {
    // The parser throws for a malformed patch.
    return false;
  }
}

/**
 * Every unit's identity and text, as one string to compare.
 *
 * It sorts the units, because `renderPatch` orders files by path even when the original doesn't.
 */
function describeUnits(units: { texts: Map<HunkIdentity, HunkText> }): string {
  return [...units.texts]
    .map((entry) => JSON.stringify([hunkKey(entry[0]), entry[1]]))
    .sort()
    .join("\n");
}

/** The text to save for a unit. It has no unchanged lines when Biff can't rebuild the patch. */
function savedText(text: HunkText, rebuildable: boolean): HunkText {
  return rebuildable
    ? { ...text, before: text.before ?? [], after: text.after ?? [] }
    : { ...text, before: undefined, after: undefined };
}

/** A hunk's changed lines as `side:line`. I.e. `-a +b` at line 4 gives `["LEFT:4", "RIGHT:4"]`. */
function changedLines(hunk: SavedPatchHunk): string[] {
  const counts = hunkLineCounts(hunk.diffText);
  return [
    ...Array.from({ length: counts.old }, (_, index) => `LEFT:${hunk.oldLine + index}`),
    ...Array.from({ length: counts.new }, (_, index) => `RIGHT:${hunk.newLine + index}`),
  ];
}
