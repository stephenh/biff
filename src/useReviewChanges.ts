import { useMemo } from "react";
import type { PullRequestStatus } from "../shared/types";
import { useOptimisticSave } from "./useOptimisticSave";
import type { PullRequestRef } from "../server/trpc/refs";
import { reviewAlias } from "../shared/reviewAlias";
import { trpc } from "./trpc";

/**
 * One save queue for every PR's acknowledgment, keyed by PR alias.
 *
 * Acknowledging newer changes during an older save serializes behind it rather than racing it.
 */
export const reviewChangesScope = "review-changes";

/** Share explicit acknowledgment across headers, dialogs, and inbox rows without treating browsing as review. */
export function useReviewChanges(pr: PullRequestRef, status?: PullRequestStatus) {
  const key = reviewAlias(pr);
  const saved = useMemo(
    () => new Map([[key, reviewChangesValue(status)]]),
    [key, status?.viewerNewChanges, status?.newChangesVersion],
  );
  const saves = useOptimisticSave(reviewChangesScope, saved);
  const current = status
    ? {
        ...status,
        viewerNewChanges: Boolean(
          status.viewerNewChanges &&
          saves.value(key, reviewChangesValue(status)) < (status.newChangesVersion ?? 0),
        ),
      }
    : undefined;

  /** Keep the displayed head and version pinned while the request runs in the background. */
  function markReviewed(head: string, onSaved?: () => void) {
    if (!status?.viewerNewChanges || status.newChangesVersion === undefined) return;
    const version = status.newChangesVersion;
    saves.save(
      key,
      version,
      reviewChangesValue(status),
      async () => {
        await trpc.inbox.acknowledgeChanges.mutate({
          pr,
          head,
          version,
        });
        // Refresh failures cannot undo the acknowledged write.
        onSaved?.();
      },
      `Mark changes reviewed · ${pr.repo} #${pr.number}`,
    );
  }

  return { status: current, markReviewed };
}

/** An optimistic acknowledgment covers its version, never a newer comparison. */
export function reviewChangesValue(status?: PullRequestStatus): number {
  const version = status?.newChangesVersion ?? 0;
  return status?.viewerNewChanges ? version - 1 : version;
}
