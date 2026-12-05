import { updateHunkApprovals } from "../../server/logicalHunks";
import type { ReviewId } from "../../server/reviewStore";
import type { Storage } from "../../server/storage";
import type { ReviewedHunk } from "../../shared/hunkProgress";
import type { HunkIdentity } from "../../shared/hunkIdentity";

/** Mark one hunk or metadata unit, as the browser does when the reader toggles a single hunk. */
export function updateHunkApproval(
  storage: Storage,
  reviewId: ReviewId,
  identity: HunkIdentity,
  reviewed: boolean,
  head: string,
): Promise<ReviewedHunk[]> {
  return updateHunkApprovals(storage, reviewId, [{ identity, reviewed }], head);
}
