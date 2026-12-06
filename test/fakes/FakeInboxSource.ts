import type { InboxSource } from "../../src/server/inbox/inbox";
import type { ThreadSync } from "../../src/server/discussions/threadSync";
import type {
  InboxTab,
  PullEvent,
  PullRequestRead,
  TrackedPullRequest,
} from "../../src/shared/inbox/inbox";
import { prAlias } from "../../src/shared/reviewAlias";
import type { Conversation, PullRequestStatus, PullRequestSummary } from "../../src/shared/types";

/** A `ThreadSync` for inbox tests, whose refreshes do nothing. */
export const idleThreadSync: Pick<ThreadSync, "refresh"> = { refresh: async () => {} };

/**
 * A PR's status and discussion as tests describe them.
 *
 * GitHub reports the status fields through discovery, and the discussion through the conversation.
 * A test may give the whole `conversation`; otherwise `events` and `approvers` describe it.
 */
export interface FakeActivity extends PullRequestStatus {
  events: PullEvent[];
  conversation?: Conversation;
}

/** One PR as the fake GitHub knows it. */
export interface FakePullRequest {
  /** Held by reference, so a test can edit the PR between refreshes, as someone would on GitHub. */
  summary: PullRequestSummary;
  activity: FakeActivity;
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
  /** GitHub's clock, which dates review requests and their removal; tests share theirs with the inbox. */
  now: () => number = Date.now;
  /** Each approver's review ID, by lowercase login, so an approval keeps one ID across refreshes. */
  private approvals = new Map<string, number>();

  /**
   * Add a PR. By default it is open, discoverable, and reported as a requested review.
   *
   * I.e. `source.add(row, activity, { state: "MERGED", discoverable: false })` is a merged PR that only tracking finds.
   */
  add(
    summary: PullRequestSummary,
    activity: FakePullRequest["activity"],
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
  async dashboard(tab: string): Promise<PullRequestRead[]> {
    return this.pullRequests
      .filter(
        (pr) =>
          pr.state === "OPEN" &&
          pr.discoverable &&
          (tab !== "requested" || pr.activity.reviewRequested),
      )
      .map((pr) => ({ pr: structuredClone(pr.summary), status: this.status(pr) }));
  }

  /**
   * The PR's conversation as GitHub's comment and review pages return it.
   *
   * Tests describe it as `activity.events` and `activity.approvers`: each reply becomes a comment,
   * each review event a COMMENTED review, and each approver an APPROVED review. I.e. a reply
   * `inline:2` in thread `inline:1` is inline comment 2 replying to 1.
   */
  async fetchConversation(repo: string, number: string): Promise<Conversation> {
    const pr = this.find(prAlias(repo, number));
    return structuredClone(pr.activity.conversation ?? this.conversation(pr));
  }

  /** Build the conversation that `activity.events` and `activity.approvers` describe. */
  private conversation(pr: FakePullRequest): Conversation {
    const conversation: Conversation = { comments: [], inline: [], reviews: [] };
    for (const event of pr.activity.events) {
      const id = Number(event.key.slice(event.key.indexOf(":") + 1));
      const user = { login: event.actor };
      if (event.kind === "review")
        conversation.reviews.push({
          id,
          user,
          body: event.hasBody === false ? "" : "Review",
          html_url: "",
          state: "COMMENTED",
          submitted_at: event.at,
        });
      else if (event.key.startsWith("general:"))
        conversation.comments.push({ id, user, body: "Reply", html_url: "", created_at: event.at });
      else {
        const root = Number(event.thread?.slice(7) ?? id);
        conversation.inline.push({
          id,
          user,
          body: "Reply",
          html_url: "",
          created_at: event.at,
          ...(root === id ? {} : { in_reply_to_id: root }),
        });
      }
    }
    // Approvals sort before every dated review, so a later decision from the same reviewer wins.
    for (const login of pr.activity.approvers ?? []) {
      const key = login.toLowerCase();
      if (!this.approvals.has(key)) this.approvals.set(key, 900_000 + this.approvals.size);
      conversation.reviews.push({
        id: this.approvals.get(key)!,
        user: { login },
        body: "",
        html_url: "",
        state: "APPROVED",
        submitted_at: "2000-01-01T00:00:00Z",
      });
    }
    return conversation;
  }

  /** Known PRs by alias; like GitHub, a missing PR fails the whole batch. */
  async trackedPullRequests(ids: string[]): Promise<TrackedPullRequest[]> {
    return ids.map((id) => {
      const pr = this.find(id);
      return {
        pr: structuredClone(pr.summary),
        status: this.status(pr),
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

  /**
   * The PR's status, as discovery and tracked lookups report it.
   *
   * A request is dated the first time GitHub reports it, so turning `reviewRequested` back on after
   * it was off is a new request. A test that needs it to be newer than an archive advances `now`.
   */
  private status(pr: FakePullRequest): PullRequestStatus {
    if (!pr.activity.reviewRequested) pr.requestedAt = undefined;
    else pr.requestedAt ??= this.now();
    const activity = structuredClone(pr.activity);
    return {
      head: activity.head,
      reviewDecision: activity.reviewDecision,
      checks: activity.checks,
      reviewRequested: Boolean(activity.reviewRequested),
      ...(pr.requestedAt === undefined ? {} : { reviewRequestedAt: pr.requestedAt }),
    };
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
