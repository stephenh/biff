import { useEffect, useRef } from "react";
import { hunkKey, matchesHunk, type HunkIdentity } from "../../shared/diffs/hunkIdentity";
import type { SeenHunks } from "../../shared/reviews/logicalHunkObservations";
import { backgroundWrite } from "../resources/backgroundWrite";
import { useResource, resourceLabel } from "../resources/resource";
import type { ReviewRef } from "../../shared/reviews/reviews";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import { trpc } from "../resources/trpc";
import { onReviewEvent } from "../resources/resourceEvents";

/**
 * The file's earlier hunk versions, and a function to record a hunk as seen when the cursor reaches
 * it.
 *
 * Encounter saves, and Retry for a failed one, outlive the viewer that sent them.
 */
export function useLogicalHunkObservations(
  review: ReviewRef | undefined,
  head: string | undefined,
  base: string,
  complete: boolean,
) {
  const query = new URLSearchParams({ head: head ?? "", base }).toString();
  const alias = review && reviewAlias(review);
  const resource = useResource<SeenHunks>(
    review && head && complete
      ? {
          key: `${alias}/history?${query}`,
          label: resourceLabel("Load hunk history", review),
          load: (signal) => trpc.review.seenHunks.query({ review, head, base }, { signal }),
        }
      : null,
  );
  // A failed encounter is not resent on every cursor move; its Activity entry offers Retry.
  const sent = useRef(new Set<string>());

  useEffect(() => {
    if (!alias) return;
    // Reload history after the reader submits a review of this PR. The cursor stays where it is.
    const stopSubmissions = onReviewEvent("review-submitted", (submitted) => {
      if (submitted === alias) resource.refresh();
    });
    const timer = window.setInterval(resource.refreshQuiet, 5000);
    return () => {
      window.clearInterval(timer);
      stopSubmissions();
    };
  }, [alias, resource.refresh, resource.refreshQuiet]);

  /** Record the first encounter of each hunk; polling picks up what the server stored. */
  function see(identity: HunkIdentity) {
    if (!review || !head) return;
    const key = `${head}:${base}:${hunkKey(identity)}`;
    if (sent.current.has(key)) return;
    if ((resource.data?.hunks ?? []).some((unit) => matchesHunk(unit, identity))) return;
    sent.current.add(key);
    // Focus only records a current hunk. It can't change the earlier versions on display.
    // Mutating the history resource here would discard its first read if focus arrived first.
    backgroundWrite({
      activityKey: resource.activityKey,
      label: `Keep history · ${identity.path}:${identity.newLine || identity.oldLine}`,
      send: async () => {
        await trpc.review.seeHunk.mutate({ review, identity, head, base });
      },
      failed: resource.refreshQuiet,
    });
  }

  return { ...resource, see, query };
}
