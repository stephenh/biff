import type { PullRequestRef } from "../../shared/reviews/reviews";
import type { PendingReview } from "../../shared/discussions/pendingReview";
import type { PullRequest } from "../../shared/pullRequests/pullRequests";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import { activities, hasUnsavedWrites, useActivityEntries } from "../resources/activity";
import { resourceLabel, useResource } from "../resources/resource";
import { trpc } from "../resources/trpc";
import { UpdateNotice } from "../ui/UpdateNotice";

/**
 * Offer to reload when the PR gets a new head or base.
 *
 * `pullRequest` is the version on screen, and `latest` has the head and base from Biff's last read.
 * The button stays disabled while a write is in flight or failed, or while a line comment has unsent
 * text, because a reload would discard them.
 */
export function PullRequestUpdateNotice(props: {
  pr: PullRequestRef;
  pullRequest: PullRequest;
  latest: Pick<PendingReview, "currentHead" | "currentBase">;
  unsent: boolean;
}) {
  const { pr, latest } = props;
  const head = props.pullRequest.head.sha;
  const pushed = latest.currentHead !== undefined && latest.currentHead !== head;
  const rebased =
    latest.currentBase !== undefined && latest.currentBase !== props.pullRequest.base.sha;
  const commits = useResource<number | null>(
    pushed
      ? {
          key: `${reviewAlias(pr)}/newCommits/${head}/${latest.currentHead}`,
          label: resourceLabel("Count new commits", pr),
          load: (signal) => trpc.pr.newCommits.query({ pr, head }, { signal }),
        }
      : null,
  );
  const unsaved = hasUnsavedWrites(useActivityEntries());
  if (!pushed && !rebased) return null;

  /** Reload the page, unless a write or a line comment is still unsaved. */
  function reloadReview() {
    if (hasUnsavedWrites(activities.getSnapshot()) || props.unsent) return;
    window.location.reload();
  }

  return (
    <UpdateNotice
      name="PR update"
      // Show no count while it loads, when only the base changed, or when a rebase or an amend
      // replaced the head on screen.
      label={
        commits.data
          ? `${commits.data} new ${commits.data === 1 ? "commit" : "commits"}`
          : "Update available"
      }
      description={
        unsaved
          ? "Finish saving or retry failed saves before reloading. Your saved comments are kept."
          : props.unsent
            ? "Save or clear your line-comment drafts before reloading. Your saved comments are kept."
            : "Reload to review the latest code. Your saved comments are kept."
      }
      disabled={unsaved || props.unsent}
      onLoad={reloadReview}
    />
  );
}
