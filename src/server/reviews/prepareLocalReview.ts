import type { Storage } from "../database/storage";
import type { GitHubClient } from "../github/githubClient";
import type { WorkingCopies } from "../workingCopies/workingCopies";
import type { LocalSnapshot } from "../../shared/workingCopies/workingCopies";
import { findOrCreateLocalReview, restartLocalReview } from "./localReviews";
import { parsePatchHunks, recordLatestHunks } from "./logicalHunks";
import { beginHunkGeneration } from "./hunkGenerations";
import { parsePrAlias } from "../../shared/reviews/reviewAliases";

/**
 * Find or create a local snapshot's review, and record its hunks, before the browser or an agent
 * loads it. A snapshot of only some of the bookmark's commits comes back unchanged.
 *
 * When the review is linked to a PR, the PR decides two things. A closed PR closes the review, so
 * the bookmark starts a new one. An open PR replaces the snapshot's base with the merge base on
 * GitHub, so the local diff matches the PR's. I.e. a bookmark whose local `main` is stale still
 * shows the same hunks as its PR. The snapshot's hunks are recorded only for the bookmark's tip
 * with its default base, because only that comparison is the review's.
 */
export async function prepareLocalReview(
  storage: Storage,
  snapshot: LocalSnapshot,
  github: GitHubClient,
  workingCopies?: WorkingCopies,
): Promise<LocalSnapshot> {
  if (snapshot.changes !== "all") return snapshot;
  let identity = await findOrCreateLocalReview(storage, snapshot);
  let token = beginHunkGeneration(storage, identity.id, "local");
  if (identity.pr) {
    const { repo, number } = parsePrAlias(identity.pr);
    const pr = await github.pullRequest(repo, number);
    if (pr.state === "closed") {
      const replacement = await restartLocalReview(storage, snapshot, token);
      identity = replacement.identity;
      if (!replacement.token) return { ...snapshot, identity, reviewKey: identity.id };
      token = replacement.token;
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
      token,
      snapshot.base?.commit_id ?? "",
    );
  }
  // Hunks are recorded before the review loads, so unlike a PR there is no background job to wait for.
  return { ...snapshot, identity, reviewKey: identity.id };
}
