import { parsePatchFiles, type FileDiffMetadata } from "@pierre/diffs";
import { splitSemanticChanges } from "../../shared/diffs/semanticChanges";
import { diffMetrics, trackDiffFile } from "./diffMetrics";

/**
 * Parse a review's patch into files, rejecting a patch with none.
 *
 * The server already hides whitespace-only changes: `GhClient` filters GitHub's diffs, and jj and
 * Git run with `--ignore-all-space`.
 */
export function parsePatch(text: string, reviewLabel?: string): FileDiffMetadata[] {
  const review = reviewLabel === undefined ? undefined : diffMetrics.begin(reviewLabel);
  const started = performance.now();
  let phaseStarted = started;
  const files = parsePatchFiles(text, undefined, true).flatMap((entry) => entry.files);
  if (review !== undefined)
    diffMetrics.record(review, {
      phase: "patch parsing",
      durationMs: performance.now() - phaseStarted,
    });
  if (files.length === 0) throw new Error("No file changes found in this diff.");
  for (const file of files) {
    phaseStarted = performance.now();
    splitSemanticChanges([file]);
    if (review !== undefined) {
      trackDiffFile(file, review);
      diffMetrics.record(review, {
        phase: "semantic splitting",
        file: file.name,
        durationMs: performance.now() - phaseStarted,
      });
    }
  }
  if (review !== undefined) {
    diffMetrics.files(review, files.length);
    diffMetrics.record(review, {
      phase: "review preparation (inclusive)",
      durationMs: performance.now() - started,
      characters: text.length,
    });
  }
  return files;
}
