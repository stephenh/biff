import type { Storage } from "./storage";
import type { GitHub } from "./github";
import type { Workspaces } from "./workspaces";
import type { LocalReview } from "../shared/types";
import { localReview, closeReview } from "./reviewStore";
import { beginHunkReconciliation, parsePatchHunks, recordLatestHunks } from "./logicalHunks";
import { acceptSnapshot } from "./reviewSnapshots";
import { startReviewReconciliation } from "./reviewReconciliation";
import { parsePatchFiles } from "@pierre/diffs";
import { parsePrAlias, reviewAlias } from "../shared/reviewAlias";

/** Attach the shared durable review lifetime and PR comparison to a local or agent snapshot. */
export async function prepareLocalReview(
  storage: Storage,
  snapshot: LocalReview,
  github: GitHub,
  workspaces?: Workspaces,
): Promise<LocalReview> {
  if (snapshot.changes !== "all") return snapshot;
  let identity = await localReview(storage, snapshot);
  const reconciliation = beginHunkReconciliation(storage, identity.id, "local");
  if (identity.pr) {
    const { repo, number } = parsePrAlias(identity.pr);
    const pr = await github.pullRequest(repo, number);
    if (pr.state === "closed") {
      await closeReview(storage, identity.id);
      identity = await localReview(storage, snapshot);
    } else if (workspaces && snapshot.tip) {
      // The target tip may not exist locally; use the GitHub fork rather than a stale local bookmark.
      const base = await github.mergeBase(repo, pr.base.sha, pr.head.sha);
      snapshot = await workspaces.bookmarkReview(
        snapshot.workspace.id,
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
  // Local snapshots finish their inexpensive reconciliation inline, but expose the
  // same readiness contract as PRs so the viewer has no provider-specific polling.
  startReviewReconciliation(
    storage,
    reviewAlias({ workspace: snapshot.workspace.id, id: identity.id }),
    { head: snapshot.selected.commit_id, base: snapshot.base?.commit_id ?? null },
    parsePatchFiles(snapshot.patch, undefined, true).flatMap((entry) =>
      entry.files.map((file) => file.name),
    ),
    async (reporter) => {
      reporter.sharedReady();
    },
  );
  return {
    ...acceptSnapshot(storage.db, { ...snapshot, identity, progressScope: identity.id }),
    reconciliation: true,
  };
}
