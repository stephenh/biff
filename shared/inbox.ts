import type { PullRequestStatus, PullRequestSummary } from "./types";

/** Which inbox tab: My PRs ("authored") or Needs Review ("requested"). */
export type InboxTab = "authored" | "requested";
export interface TrackedPullRequest {
  pr: PullRequestSummary;
  state: "OPEN" | "CLOSED" | "MERGED";
  closedAt?: string | null;
  tab: InboxTab;
}

export type InboxFilter = "todo" | "waiting" | "follow-ups" | "snoozed" | "archived" | "all";
/** A reply or review on a PR, which the inbox counts toward unread work. */
export interface PullEvent {
  key: string;
  actor: string;
  at: string;
  kind: "reply" | "review";
  thread?: string;
  hasBody?: boolean;
}
/** A PR's review status with its head and the reply and review events since. */
export interface PullTimeline extends PullRequestStatus {
  head: string;
  headAuthor: string;
  events: PullEvent[];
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
  /** When the inbox archived this completed PR by itself; a manual archive is `personal.archived`. */
  autoArchivedAt?: number;
  activity?: PullTimeline;
  personal: PersonalState;
  /** Outstanding review request, or an open authored PR on My PRs. */
  needsReview?: boolean;
  /** An active author handoff after my latest Comment or Request changes review. */
  waitingOnAuthor?: boolean;
  waitingSince?: string;
  unreadThreads?: number;
  unread: boolean;
  activityError?: string;
  followUpCount: number;
}
/** One inbox tab's PRs, with the state of their refresh from GitHub. */
export interface InboxList {
  prs: InboxPR[];
  updatedAt: number | null;
  refreshing: boolean;
  error?: string;
  truncated: boolean;
  preferences?: { repository: string };
}
export type InboxAction =
  | { action: "archive" | "restore" | "unsnooze" | "snooze" }
  | { action: "set"; personal: PersonalState }
  | { action: "undo"; token: string };

/** All includes history; active work excludes archives and unexpired snoozes. */
export function inboxMatches(pr: InboxPR, filter: InboxFilter, now = Date.now()): boolean {
  if (filter === "all") return true;
  const archived = pr.personal.archived || Boolean(pr.autoArchivedAt);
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
      !pr.activity?.viewerNewChanges,
    );
  if (filter === "follow-ups") return pr.followUpCount > 0;
  return Boolean(
    pr.needsReview ||
    pr.unread ||
    pr.followUpCount > 0 ||
    (pr.state !== "CLOSED" && pr.state !== "MERGED" && pr.activity?.viewerNewChanges),
  );
}
