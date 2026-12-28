import type {
  PullRequest,
  PullRequestStatus,
  PullRequestSummary,
  RefreshState,
} from "../pullRequests/pullRequests";

/** Which inbox tab: My PRs ("authored") or Needs Review ("requested"). */
export type InboxTab = "authored" | "requested";
/** One PR as a GitHub search or lookup returns it: its summary, status and, usually, its overview. */
export interface PullRequestRead {
  pr: PullRequestSummary;
  status: PullRequestStatus;
  /** Missing only when GitHub omits a field the overview needs, such as a deleted base's SHA. */
  overview?: PullRequest;
}
export interface TrackedPullRequest extends PullRequestRead {
  state: "OPEN" | "CLOSED" | "MERGED";
  /** GitHub's closure time. GitHub also closes a PR when it merges it. */
  closedAt?: string | null;
  mergedAt?: string | null;
  tab: InboxTab;
}

export type InboxFilter = "todo" | "waiting" | "shipped" | "snoozed" | "archived" | "all";
/** How long a merged PR stays in Shipped, from its merge: 7 days, when unapproved PRs archive. */
export const shippedFor = 7 * 86_400_000;
/** A reply or review on a PR, which the server counts toward unread work. */
export interface PullEvent {
  key: string;
  actor: string;
  at: string;
  kind: "reply" | "review";
  thread?: string;
  hasBody?: boolean;
}
export interface PersonalState {
  archived: boolean;
  restoredUntil: number;
  snoozeUntil: number;
}
export interface InboxPR extends PullRequestSummary {
  id: string;
  state?: TrackedPullRequest["state"];
  closedAt?: number;
  mergedAt?: number;
  /**
   * What I left undone when the PR merged: my review request, open follow-ups, or both. Missing
   * when I left nothing, or reviewed it after the merge.
   */
  shipped?: { missedRequest: boolean; missedFollowUps: number };
  /** When the inbox archived this completed PR by itself; a manual archive is `personal.archived`. */
  autoArchivedAt?: number;
  /** Missing until Biff first saves the PR's status from GitHub. */
  status?: PullRequestStatus;
  personal: PersonalState;
  /** Outstanding review request, or an open authored PR on My PRs. */
  needsReview?: boolean;
  /** An active author handoff after my latest Comment or Request changes review. */
  waitingOnAuthor?: boolean;
  waitingSince?: string;
  /** How many threads have a message the reader hasn't read. */
  unreadThreads: number;
  /** The PR's last failed refresh from GitHub, from the inbox or the PR page. */
  refreshError?: string;
  followUpCount: number;
}
/** An `InboxList` without its PRs. The server answers only this when the browser's list is current. */
export interface InboxStatus extends RefreshState {
  /** A hash of `prs`, `truncated` and `preferences`. It ignores changes to the refresh state. */
  version: string;
}
/** One inbox tab's PRs, with the state of their refresh from GitHub. */
export interface InboxList extends InboxStatus {
  prs: InboxPR[];
  truncated: boolean;
  preferences?: { repository: string };
}
export type InboxAction =
  | { action: "archive" | "restore" | "unsnooze" | "snooze" }
  | { action: "set"; personal: PersonalState };

/** Whether the reader archived the PR, or Biff archived it automatically. */
export function isArchived(pr: Pick<InboxPR, "personal" | "autoArchivedAt">): boolean {
  return pr.personal.archived || Boolean(pr.autoArchivedAt);
}

/** All includes history; active work excludes archives and unexpired snoozes. */
export function inboxMatches(pr: InboxPR, filter: InboxFilter, now = Date.now()): boolean {
  if (filter === "all") return true;
  const archived = isArchived(pr);
  if (filter === "archived") return archived;
  if (archived) return false;
  const snoozed = pr.personal.snoozeUntil > now;
  if (filter === "snoozed") return snoozed;
  if (snoozed) return false;
  if (filter === "waiting")
    return Boolean(
      pr.waitingOnAuthor &&
      pr.state !== "CLOSED" &&
      pr.state !== "MERGED" &&
      !pr.needsReview &&
      !pr.status?.viewerNewChanges,
    );
  // Shipped ages out a week after the merge, without a server job, as `now` passes it.
  if (filter === "shipped")
    return Boolean(pr.shipped && pr.mergedAt !== undefined && now < pr.mergedAt + shippedFor);
  return Boolean(
    pr.needsReview ||
    pr.unreadThreads > 0 ||
    pr.followUpCount > 0 ||
    (pr.state !== "CLOSED" && pr.state !== "MERGED" && pr.status?.viewerNewChanges),
  );
}
