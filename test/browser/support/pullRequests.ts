import type { PullRequestRef } from "../../../src/shared/reviews/reviews";
import { expect, type Biff } from "./server";

/**
 * Have Biff sync the PR from GitHub, as its background refresh does, and wait until the diff is saved.
 *
 * Opening a PR shows what Biff last saved. So after a push, a page shows the new head only once Biff
 * has synced it.
 */
export async function syncPullRequest(biff: Biff, pr: PullRequestRef): Promise<void> {
  await biff.api.pr.status.query({ pr, refresh: true });
  await expect
    .poll(async () => (await biff.api.pr.status.query({ pr })).sync.refreshing)
    .toBe(false);
  // If a page opened the PR before Biff saved it, a job is still saving the diff.
  await expect
    .poll(async () => (await biff.api.pr.openDiff.query({ pr })).reconciliation)
    .toBeUndefined();
}
