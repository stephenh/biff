import { useEffect, useRef } from "react";
import { hunkKey, matchesHunk, type HunkIdentity } from "../../shared/diffs/hunkIdentity";
import type { SeenHunks } from "../../shared/progress/hunkHistory";
import { useResource, resourceLabel } from "../resources/resource";
import type { ReviewRef } from "../../server/trpc/refs";
import { reviewAlias } from "../../shared/reviewAlias";
import { trpc } from "../resources/trpc";

/**
 * The file's earlier hunk versions, and a function to record a hunk as seen when the cursor reaches
 * it.
 *
 * Encounter saves, and Retry for a failed one, outlive the viewer that sent them.
 */
export function useHunkHistory(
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
    /**
     * Reload history after the reader submits a review of this PR.
     *
     * The cursor stays where it is.
     */
    function refreshHistory(event: Event) {
      if ((event as CustomEvent<string>).detail === alias) resource.refresh();
    }
    window.addEventListener("biff-review-submitted", refreshHistory);
    const timer = window.setInterval(resource.refreshQuiet, 5000);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("biff-review-submitted", refreshHistory);
    };
  }, [alias, resource.refresh, resource.refreshQuiet]);

  /** Record the first encounter of each hunk; polling picks up what the server stored. */
  function see(identity: HunkIdentity) {
    if (!review || !head) return;
    const key = `${head}:${base}:${hunkKey(identity)}`;
    if (sent.current.has(key)) return;
    if ((resource.data?.hunks ?? []).some((unit) => matchesHunk(unit, identity))) return;
    sent.current.add(key);
    resource.mutate(
      `Keep history · ${identity.path}:${identity.newLine || identity.oldLine}`,
      (current) =>
        current && {
          ...current,
          hunks: [
            ...current.hunks,
            { ...identity, seenAt: new Date().toISOString(), present: true },
          ],
        },
      async () => {
        await trpc.review.seeHunk.mutate({ review, identity, head, base });
      },
    );
  }

  return { ...resource, see, query };
}
