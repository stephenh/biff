import type { InboxSource } from "../../server/inbox";
import type { ActivitySnapshot } from "../../server/prActivity";
import type { PullTimeline, InboxTab, TrackedPullRequest } from "../../shared/inbox";
import { prAlias } from "../../shared/reviewAlias";
import type { PullRequestSummary } from "../../shared/types";

/** One PR as the fake GitHub knows it. */
export interface FakePullRequest {
  /** Held by reference, so a test can edit the PR between refreshes, as someone would on GitHub. */
  summary: PullRequestSummary;
  activity: PullTimeline;
  state: TrackedPullRequest["state"];
  closedAt?: string | null;
  /** Whether GitHub's queue searches find this PR while it is open. A PR opened only by URL is not. */
  discoverable: boolean;
  /** The queue a tracked-PR lookup reports for this PR. */
  tab: InboxTab;
  /** The PR's diff, which follow-up refreshes read. */
  patch: string;
  /** When GitHub last requested the viewer's review, while `activity.reviewRequested` is true. */
  requestedAt?: number;
}

/**
 * GitHub as the inbox sees it, for inbox tests.
 *
 * It keeps PRs as state and answers every `InboxSource` method from that state, so no test gets
 * different inbox behavior by leaving a method out. A test that needs a held or failing request
 * replaces that one method on its instance.
 */
export class FakeInboxSource implements InboxSource {
  readonly pullRequests: FakePullRequest[] = [];
  threadSync: InboxSource["threadSync"] = { refresh: async () => {} };
  /** GitHub's clock, which dates review requests and their removal; tests share theirs with the inbox. */
  now: () => number = Date.now;

  /**
   * Add a PR. By default it is open, discoverable, and reported as a requested review.
   *
   * I.e. `source.add(row, activity, { state: "MERGED", discoverable: false })` is a merged PR that only tracking finds.
   */
  add(
    summary: PullRequestSummary,
    activity: PullTimeline,
    options: Partial<Omit<FakePullRequest, "summary" | "activity">> = {},
  ): FakePullRequest {
    const pr: FakePullRequest = {
      summary,
      activity,
      state: "OPEN",
      discoverable: true,
      tab: "requested",
      patch: "",
      ...options,
    };
    this.pullRequests.push(pr);
    return pr;
  }

  /** Open, discoverable PRs; Needs Review finds only PRs that still request the viewer's review. */
  async dashboard(tab: string): Promise<PullRequestSummary[]> {
    return this.pullRequests
      .filter(
        (pr) =>
          pr.state === "OPEN" &&
          pr.discoverable &&
          (tab !== "requested" || pr.activity.reviewRequested),
      )
      .map((pr) => structuredClone(pr.summary));
  }

  /**
   * The PR's current status and discussion.
   *
   * A request is dated the first time GitHub reports it, so turning `reviewRequested` back on after
   * it was off is a new request. A test that needs it to be newer than an archive advances `now`.
   */
  async dashboardActivity(repo: string, number: string): Promise<ActivitySnapshot> {
    const pr = this.find(prAlias(repo, number));
    if (!pr.activity.reviewRequested) pr.requestedAt = undefined;
    else pr.requestedAt ??= this.now();
    return {
      ...structuredClone(pr.activity),
      ...(pr.requestedAt === undefined ? {} : { reviewRequestedAt: pr.requestedAt }),
      startedAt: Date.now(),
    };
  }

  /** Known PRs by alias; like GitHub, a missing PR fails the whole batch. */
  async trackedPullRequests(ids: string[]): Promise<TrackedPullRequest[]> {
    return ids.map((id) => {
      const pr = this.find(id);
      return {
        pr: structuredClone(pr.summary),
        state: pr.state,
        ...(pr.closedAt === undefined ? {} : { closedAt: pr.closedAt }),
        tab: pr.tab,
      };
    });
  }

  /** The PR's diff at `head`, which fails if the PR has moved on, as `GitHub.verifiedPrDiff` does. */
  async verifiedPrDiff(
    repo: string,
    number: string,
    head: string,
  ): Promise<{ patch: string; commits: string[] }> {
    const pr = this.find(prAlias(repo, number));
    if (pr.activity.head !== head)
      throw new Error("PR changed while refreshing follow-ups; retrying on the next refresh");
    return { patch: pr.patch, commits: [head] };
  }

  /**
   * Clear the viewer's review request, so Needs Review's discovery no longer finds the PR.
   *
   * Returns the removal time, or undefined when no request was outstanding, as `GitHub` does.
   */
  async removeReviewRequest(repo: string, number: string): Promise<number | undefined> {
    const pr = this.find(prAlias(repo, number));
    if (!pr.activity.reviewRequested) return;
    pr.activity.reviewRequested = false;
    pr.requestedAt = undefined;
    return this.now();
  }

  /** The PR an alias names, such as `example/repo/1`. */
  private find(alias: string): FakePullRequest {
    const pr = this.pullRequests.find(
      (entry) => prAlias(entry.summary.repository.nameWithOwner, entry.summary.number) === alias,
    );
    if (!pr) throw new Error(`Could not refresh tracked PR ${alias}`);
    return pr;
  }
}
