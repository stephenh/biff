import { useEffect, useMemo } from "react";
import { changeKey, matchesChange, type ChangeIdentity } from "../shared/progress";
import type { SeenHunks } from "../shared/hunkHistory";
import { useResource, resourceLabel } from "./api";
import { useOptimisticSave } from "./useOptimisticSave";
import type { ReviewRef } from "../server/trpc/refs";
import { reviewAlias } from "../shared/reviewAlias";
import { trpc } from "./trpc";

/**
 * Retain encountered identities without coupling cursor movement to saves or review completion.
 *
 * The shared queue keeps encounter saves and retries alive after the viewer unmounts.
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
  const scope = `seen:${alias}`;
  const saved = useMemo(
    () => new Map((resource.data?.hunks ?? []).map((unit) => [changeKey(unit), true])),
    [resource.data],
  );
  const queue = useOptimisticSave(scope, saved);

  useEffect(() => {
    if (!alias) return;
    /** Publication retains the submitted inventory without moving the reading cursor. */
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

  /** Failed encounters keep their retry receipt instead of retrying on every renderer callback. */
  function see(identity: ChangeIdentity) {
    if (!review || !head) return;
    const key = changeKey(identity);
    const confirmed = (resource.data?.hunks ?? []).some((unit) => matchesChange(unit, identity));
    if (queue.intent(key, confirmed)) return;
    queue.save(
      key,
      true,
      confirmed,
      async () => {
        // The queue retains this acknowledgement until polling catches up. A focus save
        // must not replace an in-flight summary containing other historical hunks.
        await trpc.review.seeHunk.mutate({ review, identity, head, base });
      },
      `Keep history · ${identity.path}:${identity.newLine || identity.oldLine}`,
    );
  }

  return { ...resource, scope, see, query };
}
