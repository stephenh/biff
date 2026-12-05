import { updateHunkApprovals } from "../../src/server/progress/logicalHunks";
import type { ReviewId } from "../../src/server/reviews/reviewStore";
import type { Storage } from "../../src/server/database/storage";
import type { ReviewedHunk } from "../../src/shared/progress/hunkProgress";
import type { HunkIdentity } from "../../src/shared/diffs/hunkIdentity";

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
