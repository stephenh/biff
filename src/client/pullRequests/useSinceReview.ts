import { useEffect } from "react";
import type { ReviewRef } from "../../shared/reviews/reviews";
import type { SinceReview } from "../../shared/progress/sinceReview";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import { resourceLabel, useResource } from "../resources/resource";
import { trpc } from "../resources/trpc";
import { onReviewEvent } from "../resources/resourceEvents";

const noHunks: SinceReview["hunks"] = [];

/**
 * Load which hunks are new since the reader last submitted a GitHub review of this PR.
 *
 * Only GitHub records review submissions, so local reviews have no hunks. The list refreshes every
 * five seconds and right after the reader submits a review. Hunks for a different head or base
 * than this diff are ignored.
 */
export function useSinceReview(
  review: ReviewRef | undefined,
  head: string | undefined,
  base: string | undefined,
  /** The server has reconciled this comparison, so its hunks can be matched. */
  reconciled: boolean,
) {
  const alias = review && reviewAlias(review);
  const pr = review && "repo" in review ? review : undefined;
  // The head and base only make the key unique per comparison; the server reads the latest review.
  const sinceReview = useResource<SinceReview>(
    pr && reconciled
      ? {
          key: `${alias}/since-review?head=${head}&base=${base}`,
          label: resourceLabel("Load changes since your review", pr),
          load: (signal) => trpc.pr.sinceReview.query({ pr }, { signal }),
        }
      : null,
  );
  const data = sinceReview.data;
  const hunks = data && data.head === head && data.base === base ? data.hunks : noHunks;

  useEffect(() => {
    if (!pr) return;
    // Reload the labels after the reader submits a review of this PR. The cursor stays where it is.
    const stopSubmissions = onReviewEvent("review-submitted", (submitted) => {
      if (submitted === alias) sinceReview.refresh();
    });
    const timer = window.setInterval(sinceReview.refreshQuiet, 5000);
    return () => {
      window.clearInterval(timer);
      stopSubmissions();
    };
  }, [pr && alias, sinceReview.refresh, sinceReview.refreshQuiet]);

  return {
    hunks,
    /** The GitHub review the hunks compare against. */
    reviewId: data?.review?.id,
    error: sinceReview.error,
    refresh: sinceReview.refresh,
  };
}
