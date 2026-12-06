import type { Storage } from "../database/storage";
import type { GitHubClient } from "../github/githubClient";
import type { WorkingCopies } from "../workingCopies/workingCopies";
import type { LocalSnapshot } from "../../shared/types";
import { findOrCreateLocalReview, closeReview } from "./reviews";
import {
  beginHunkReconciliation,
  parsePatchHunks,
  recordLatestHunks,
} from "../progress/logicalHunks";
import { acceptSnapshot } from "./reviewSnapshots";
import { parsePrAlias } from "../../shared/reviewAlias";

/** Attach the shared logical review and PR comparison to a local or agent snapshot. */
export async function prepareLocalReview(
  storage: Storage,
  snapshot: LocalSnapshot,
  github: GitHubClient,
  workingCopies?: WorkingCopies,
): Promise<LocalSnapshot> {
  if (snapshot.changes !== "all") return snapshot;
  let identity = await findOrCreateLocalReview(storage, snapshot);
  const reconciliation = beginHunkReconciliation(storage, identity.id, "local");
  if (identity.pr) {
    const { repo, number } = parsePrAlias(identity.pr);
    const pr = await github.pullRequest(repo, number);
    if (pr.state === "closed") {
      await closeReview(storage, identity.id);
      identity = await findOrCreateLocalReview(storage, snapshot);
    } else if (workingCopies && snapshot.tip) {
      // The target tip may not exist locally; use the GitHub fork rather than a stale local bookmark.
      const base = await github.mergeBase(repo, pr.base.sha, pr.head.sha);
      snapshot = await workingCopies.bookmarkSnapshot(
        snapshot.workingCopy.id,
        snapshot.bookmark,
        snapshot.changes,
        base,
        snapshot.followWorkingCopy,
      );
      snapshot.baseLabel = pr.base.ref;
      snapshot.baseOverride = undefined;
    }
  }
  // Local reviews have no server-side progress totals, so they skip import-only classification.
  if (snapshot.tip && !snapshot.baseOverride) {
    const hunks = await parsePatchHunks(snapshot.patch, snapshot.selected.commit_id);
    await recordLatestHunks(
      storage,
      identity.id,
      hunks,
      snapshot.selected.commit_id,
      "local",
      reconciliation,
      snapshot.base?.commit_id ?? "",
    );
  }
  // Hunks are recorded before the review loads, so unlike a PR there is no background job to wait for.
  return acceptSnapshot(storage.db, { ...snapshot, identity, progressScope: identity.id });
}
