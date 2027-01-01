import type { InboxPR } from "../../shared/inbox/inbox";
import type { PullRequest, PullRequestStatus } from "../../shared/pullRequests/pullRequests";
import type { PullRequestRef } from "../../shared/reviews/reviews";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import { useResource, resourceLabel } from "../resources/resource";
import { OverviewDialog } from "../pullRequests/OverviewDialog";
import { PullRequestOverview } from "../pullRequests/PullRequestOverview";
import { PullRequestComments } from "../discussions/PullRequestComments";
import { usePendingReviewWithActivity } from "../discussions/usePendingReview";
import { useConversation } from "../discussions/useConversation";
import { useLocalDiscussion } from "../discussions/LocalDiscussion";
import { FileComments } from "../discussions/FileComments";
import { useLocation } from "wouter";
import { trpc } from "../resources/trpc";

/** Load the PR overview without fetching or mounting the diff viewer behind the inbox. */
export function InboxDiscussion(props: {
  item: InboxPR;
  view: "overview" | "comments";
  unreadOnly: boolean;
  onMarkReviewed(head: string): void;
  onClose(): void;
}) {
  const pr = { repo: props.item.repository.nameWithOwner, number: props.item.number };
  const alias = reviewAlias(pr);
  const overview = useResource<PullRequest>({
    key: `${alias}/overview`,
    label: resourceLabel("Load PR overview", pr),
    cached: (signal, refresh) => trpc.pr.overview.query({ pr, refresh }, { signal }),
  });

  if (!overview.data) {
    if (props.view === "comments")
      return (
        <FileComments
          files={[]}
          path=""
          threads={[]}
          unreadOnly={props.unreadOnly}
          activityKey={overview.activityKey}
          reviewOnly
          loading={overview.loading}
          error={overview.error}
          onRetry={overview.refresh}
          context={<strong>{props.item.title}</strong>}
          onReply={() => {}}
          onClose={props.onClose}
        />
      );
    return (
      <OverviewDialog
        title={props.item.title}
        activityKeys={[overview.activityKey]}
        onClose={props.onClose}
      >
        <p className="muted">
          {overview.error
            ? "Overview unavailable. Open Activity to retry."
            : "Loading PR overview…"}
        </p>
      </OverviewDialog>
    );
  }

  return props.view === "overview" ? (
    <InboxOverview
      pr={pr}
      pullRequest={overview.data}
      status={props.item.status}
      onMarkReviewed={props.onMarkReviewed}
      onClose={props.onClose}
    />
  ) : (
    <InboxComments
      pr={pr}
      pullRequest={overview.data}
      unreadOnly={props.unreadOnly}
      onClose={props.onClose}
    />
  );
}

/** Overview does not need to fetch comment threads or change their read state. */
function InboxOverview(props: {
  pr: PullRequestRef;
  pullRequest: PullRequest;
  status?: PullRequestStatus;
  onMarkReviewed(head: string): void;
  onClose(): void;
}) {
  const pendingReview = usePendingReviewWithActivity(
    props.pr,
    props.pullRequest.head.sha,
    props.pullRequest.base.sha,
  );
  return (
    <PullRequestOverview
      pr={props.pr}
      pullRequest={props.pullRequest}
      status={props.status}
      pendingReview={pendingReview}
      onMarkReviewed={props.onMarkReviewed}
      onClose={props.onClose}
    />
  );
}

/** Both the inbox and diff viewer supply the same review-wide comment browser. */
function InboxComments(props: {
  pr: PullRequestRef;
  pullRequest: PullRequest;
  unreadOnly: boolean;
  onClose(): void;
}) {
  const [, navigate] = useLocation();
  const conversation = useConversation(props.pr);
  const local = useLocalDiscussion(
    props.pr,
    { commitId: props.pullRequest.head.sha, baseCommitId: props.pullRequest.base.sha },
    conversation.data?.viewer,
    conversation.refresh,
  );
  return (
    <PullRequestComments
      {...props}
      conversation={conversation}
      local={local}
      onGoToCode={(line) => {
        const query = new URLSearchParams({
          path: line.path,
          line: String(line.line),
          side: line.side,
        });
        if (line.approximate) query.set("approximate", "1");
        props.onClose();
        navigate(`/pr/${props.pr.repo}/${props.pr.number}?${query}`);
      }}
    />
  );
}
