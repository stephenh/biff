import type {
  CachedRead,
  PullRequest,
  PullRequestStatus,
  RefreshState,
} from "../../shared/pullRequests/pullRequests";
import type { Conversation } from "../../shared/discussions/githubComments";
import type { GitHubClient } from "../github/githubClient";
import type { Storage } from "../database/storage";
import type { ThreadSync } from "../discussions/threadSync";
import { announceConversation, saveConversation } from "./conversationImport";
import { readConversation } from "./conversation";
import type { ManagedWorkingCopies } from "../workingCopies/managedWorkingCopies";
import {
  queryHasPullRequest,
  queryPullRequestRow,
  queryPullRequestStatus,
  storeOverview,
  updateRefreshError,
  updateRefreshSuccess,
  updateStatus,
  updateConversationRefreshedAt,
} from "./pullRequestStore";
import { viewerReviewStatus } from "../../shared/inbox/pullRequestStatus";
import { followLatestReview, newChangesStatus } from "../inbox/newChanges";
import { insertUserStateIfMissing } from "../inbox/inboxStore";
import { saveLifecycle } from "../inbox/lifecycle";
import { autoReadComments } from "../discussions/commentReads";
import { conversationActivity } from "../../shared/discussions/commentActivity";
import { reconcileFollowUpThreads } from "../progress/followUps";
import { invalidateSinceReview } from "../progress/sinceReview";
import { queryReviewByAlias } from "../reviews/reviewStore";
import { prAlias } from "../../shared/reviewAlias";
import { errorMessage } from "../../shared/errors";

/** Each cached PR read and the type it serves. */
export interface CachedPrReads {
  overview: PullRequest;
  status: PullRequestStatus;
  conversation: Conversation;
}
type Resource = keyof CachedPrReads;
type Snapshot = CachedPrReads[Resource];
const interval = 120_000;

/**
 * Answer a PR's overview, status and conversation from SQLite at once, and refresh them from
 * GitHub in the background. One refresh runs per PR, and the three reads share it.
 */
export class PullRequestReads {
  private pending = new Map<string, Promise<void>>();
  private failures = new Map<string, { error: string; at: number }>();

  constructor(
    private storage: Storage,
    private viewer: string,
    private github: Pick<GitHubClient, "pullRequest" | "status" | "conversation">,
    private threadSync: Pick<ThreadSync, "refresh">,
    private managedWorkingCopies: Pick<ManagedWorkingCopies, "observeHead">,
    private now: () => number = Date.now,
  ) {}

  /**
   * One of a PR's saved reads, from SQLite, and the state of its refresh from GitHub.
   *
   * It never waits for GitHub. `data` is missing until Biff has saved the resource, so the browser
   * shows it as loading rather than empty. The status and the conversation count only when they
   * were read as the current viewer; the overview is the same for everyone.
   *
   * It also starts a background refresh when the resource is at least two minutes old, unless the
   * last refresh failed less than two minutes ago. `force`, which the reader's Retry sends, always
   * starts one. I.e. a status saved three minutes ago answers at once with `refreshing: true`.
   */
  async read<R extends Resource>(
    repo: string,
    number: number,
    resource: R,
    force = false,
  ): Promise<CachedRead<CachedPrReads[R]>> {
    const viewer = this.viewer;
    const alias = prAlias(repo, number);
    const row = queryPullRequestRow(this.storage.db, alias);
    const failure = this.failures.get(alias);
    const sameViewer =
      (resource === "status" ? row?.status_viewer : row?.conversation_viewer)?.toLowerCase() ===
      viewer.toLowerCase();
    // The overview is the same for every viewer; status and the conversation are the viewer's.
    const updatedAt =
      resource === "overview" || sameViewer ? row?.[`${resource}_refreshed_at_ms`] : undefined;
    let data: Snapshot | undefined;
    if (resource === "overview" && row?.overview_json)
      data = JSON.parse(row.overview_json) as PullRequest;
    if (resource === "status" && sameViewer) {
      const status = queryPullRequestStatus(this.storage.db, alias, viewer);
      if (status)
        data = {
          ...status,
          ...viewerReviewStatus(status, viewer),
          ...newChangesStatus(this.storage.db, alias),
        };
    }
    if (resource === "conversation" && row?.conversation_refreshed_at_ms)
      data = readConversation(this.storage, alias, viewer, sameViewer);
    const due = updatedAt === undefined || updatedAt === null || this.now() - updatedAt >= interval;
    const error = row?.refresh_error ?? failure?.error;
    const coolingDown =
      error && this.now() - (row?.refresh_attempted_at_ms ?? failure?.at ?? 0) < interval;
    if (force || (due && !coolingDown)) this.refresh(repo, number);
    const sync: RefreshState = {
      updatedAt: updatedAt ?? null,
      refreshing: this.pending.has(alias),
      ...(error ? { error } : {}),
    };
    // The branches above choose the snapshot by `resource`, which TypeScript cannot follow through `R`.
    return { ...(data ? { data: data as CachedPrReads[R] } : {}), sync };
  }

  /**
   * Refresh the PR from GitHub in the background. A call while one runs joins it.
   *
   * A failure is saved as the PR's refresh error, which the next read reports.
   */
  refresh(repo: string, number: number): Promise<void> {
    const alias = prAlias(repo, number);
    const existing = this.pending.get(alias);
    if (existing) return existing;
    const task = this.storage
      .serialize(`github-read:${alias}`, () => this.fetch(repo, number))
      .catch((cause) => {
        // A PR Biff never saved, such as from a mistyped URL, keeps its error in memory instead.
        const error = errorMessage(cause);
        updateRefreshError(this.storage.db, alias, error, this.now());
        this.failures.set(alias, { error, at: this.now() });
        if (this.failures.size > 128) this.failures.delete(this.failures.keys().next().value!);
      })
      .finally(() => this.pending.delete(alias));
    this.pending.set(alias, task);
    return task;
  }

  /** Wait for the refreshes that already started, before tests or shutdown close the database. */
  async drain(): Promise<void> {
    await Promise.all(this.pending.values());
  }

  /**
   * Save each resource GitHub returned in its own transaction, so one failure can't withhold another.
   *
   * A failed status request must not withhold a successful overview; a failed discussion page must
   * never turn the last complete conversation into an empty or partially fetched conversation. The
   * conversation import keeps rows Biff changed after the fetch started; see `importConversation`.
   */
  private async fetch(repo: string, number: number): Promise<void> {
    const alias = prAlias(repo, number);
    const db = this.storage.db;
    const startedAt = Date.now();
    const viewer = this.viewer;
    const readStarted = performance.now();
    const overviewRead = this.github.pullRequest(repo, number);
    const statusRead = this.github.status(repo, number);
    // Ask AI uses the overview's head. Check it without waiting for the conversation.
    // Only use the status if the overview fails, since a push can separate the two reads.
    const cleanup = overviewRead.then(
      (pr) => this.managedWorkingCopies.observeHead(alias, pr.head.sha, readStarted),
      () =>
        statusRead.then((status) =>
          this.managedWorkingCopies.observeHead(alias, status.head, readStarted),
        ),
    );
    const [overview, status, discussion] = await Promise.allSettled([
      overviewRead,
      statusRead,
      this.github.conversation(repo, number),
      cleanup,
    ]);
    const saved = await this.storage.serialize("review", async () => {
      const now = this.now();
      if (overview.status === "fulfilled")
        db.transaction(() => storeOverview(db, repo, overview.value, now))();
      // An invalid URL need not allocate a fake PR; the overview is what first saves the PR.
      if (!queryHasPullRequest(db, alias)) return false;
      if (status.status === "fulfilled")
        db.transaction(() => {
          // Save the state before `updateStatus` replaces the request that Shipped reads.
          if (status.value.state)
            saveLifecycle(this.storage, viewer, alias, { state: status.value.state }, now);
          updateStatus(db, alias, status.value, viewer, now);
        })();
      if (discussion.status === "fulfilled")
        db.transaction(() => {
          saveConversation(db, alias, discussion.value, viewer, startedAt);
          updateConversationRefreshedAt(db, alias, now);
        })();
      db.transaction(() => {
        updateRefreshSuccess(db, alias, now);
        insertUserStateIfMissing(db, alias);
        followLatestReview(db, alias, viewer);
        const review = queryReviewByAlias(db, alias);
        if (review) invalidateSinceReview(db, review.id, viewer);
      })();
      return true;
    });
    this.failures.delete(alias);
    if (saved && discussion.status === "fulfilled") {
      await announceConversation(this.storage, this.threadSync, repo, number, discussion.value);
      await autoReadComments(this.storage, alias, conversationActivity(discussion.value));
      const review = queryReviewByAlias(db, alias);
      if (review)
        await reconcileFollowUpThreads(
          this.storage,
          review.id,
          discussion.value.inline.map((comment) => comment.id),
          startedAt,
        );
    }
    for (const result of [overview, status, discussion])
      if (result.status === "rejected") throw result.reason;
  }
}
