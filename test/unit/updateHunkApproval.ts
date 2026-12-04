import { updateHunkApprovals } from "../../server/logicalHunks";
import type { ReviewId } from "../../server/reviewStore";
import type { Storage } from "../../server/storage";
import type { ChangeIdentity, ReviewedChange } from "../../shared/progress";

/** Mark one hunk or metadata unit, as the browser does when the reader toggles a single hunk. */
export function updateHunkApproval(
  storage: Storage,
  reviewId: ReviewId,
  identity: ChangeIdentity,
  reviewed: boolean,
  head: string,
): Promise<ReviewedChange[]> {
  return updateHunkApprovals(storage, reviewId, [{ identity, reviewed }], head);
}
