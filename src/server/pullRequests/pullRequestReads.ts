import type {
  CachedRead,
  PullRequest,
  PullRequestStatus,
  RefreshState,
  StackPosition,
} from "../../shared/pullRequests/pullRequests";
import type { Conversation } from "../../shared/discussions/githubComments";
import type { GitHubClient } from "../github/githubClient";
import type { Storage } from "../database/storage";
import type { ThreadSync } from "../discussions/threadSync";
import { announceConversation, saveConversation } from "./conversationImport";
import { readConversation } from "./conversation";
import {
  queryHasPullRequest,
  queryOpenPullRequests,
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
import { forEachLimited } from "../daemon/commands";
import type { TrackedPullRequest } from "../../shared/inbox/inbox";
import { prStack } from "./prStack";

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
 *
 * A PR refresh also refreshes the repository's open PRs, which the stack read shows, at most once every
 * two minutes per repository.
 */
export class PullRequestReads {
  private pending = new Map<string, Promise<void>>();
  private failures = new Map<string, { error: string; at: number }>();
  /** When Biff last started to list each repository's open PRs, by `stackKey`. */
  private listedAt = new Map<string, number>();

  constructor(
    private storage: Storage,
    private viewer: string,
    private github: Pick<
      GitHubClient,
      "overviewAndStatus" | "conversation" | "openPullRequests" | "trackedPullRequests"
    >,
    private threadSync: Pick<ThreadSync, "refresh">,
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
   * The PR's stack, from SQLite, and the state of its refresh from GitHub. It never waits for GitHub.
   *
   * It doesn't start a refresh by itself; see `refresh`. Only the reader's Retry sends `force`.
   */
  stack(repo: string, number: number, force = false): CachedRead<StackPosition | null> {
    const key = stackKey(repo);
    if (force) this.refreshOpenPullRequests(repo);
    const refreshing = this.pending.has(key);
    const error = this.failures.get(key)?.error;
    const stack = prStack(this.storage.db, this.viewer, repo, number);
    // In two cases, leave out `data`, so the browser keeps showing the last stack it got:
    // - `undefined`: this PR isn't open. I.e. it just merged, and the reader may still want to open the next
    //   PR from its old stack.
    // - `null`, which means "not stacked", but Biff is still listing the repository's open PRs, or failed to.
    //   This PR may be stacked on one that Biff hasn't saved yet.
    const keepLast = stack === undefined || (stack === null && (refreshing || error));
    return {
      ...(keepLast ? {} : { data: stack }),
      // Biff doesn't save when it last listed the repository's PRs, so `updatedAt` is always null.
      sync: { updatedAt: null, refreshing, ...(error ? { error } : {}) },
    };
  }

  /**
   * Refresh the PR from GitHub in the background. A call while one runs joins it.
   *
   * It also refreshes the repository's open PRs, for the PR's stack, unless Biff did so in the last
   * two minutes. The returned promise doesn't wait for that.
   *
   * A failure is saved as the PR's refresh error, which the next read reports.
   */
  refresh(repo: string, number: number): Promise<void> {
    const alias = prAlias(repo, number);
    const existing = this.pending.get(alias);
    if (existing) return existing;
    // The list is large, and the PRs in a stack share it, so read it at most once per interval.
    if (this.now() - (this.listedAt.get(stackKey(repo)) ?? 0) >= interval)
      this.refreshOpenPullRequests(repo);
    const task = this.storage
      .serialize(`github-read:${alias}`, () => this.fetch(repo, number))
      .catch((cause) => {
        // A PR Biff never saved, such as from a mistyped URL, keeps its error in memory instead.
        const error = errorMessage(cause);
        updateRefreshError(this.storage.db, alias, error, this.now());
        this.saveFailure(alias, error);
      })
      .finally(() => this.pending.delete(alias));
    this.pending.set(alias, task);
    return task;
  }

  /** Refresh the repository's open PRs in the background, unless a refresh is already running. */
  private refreshOpenPullRequests(repo: string): void {
    const key = stackKey(repo);
    if (this.pending.has(key)) return;
    this.listedAt.set(key, this.now());
    const task = this.fetchOpenPullRequests(repo)
      .then(() => void this.failures.delete(key))
      .catch((cause) => this.saveFailure(key, errorMessage(cause)))
      .finally(() => this.pending.delete(key));
    this.pending.set(key, task);
  }

  /**
   * Save the repository's open PRs, and the new state of each saved PR that has since closed or merged.
   *
   * The inbox's searches miss some stacked PRs, such as a teammate's draft.
   */
  private async fetchOpenPullRequests(repo: string): Promise<void> {
    const db = this.storage.db;
    const startedAt = this.now();
    const open = await this.github.openPullRequests(repo);

    // Biff saved these PRs as open, but GitHub's list no longer has them. Read each one to learn
    // whether it merged or closed. `trackedPullRequests` fails the whole batch when GitHub can't show
    // one PR, such as a deleted one, so request them separately.
    const listed = new Set(open.map((pr) => pr.number));
    const finished: TrackedPullRequest[] = [];
    await forEachLimited(
      queryOpenPullRequests(db, repo).filter((pr) => !listed.has(pr.number)),
      3,
      async (pr) => {
        const alias = prAlias(repo, pr.number);
        try {
          finished.push(...(await this.github.trackedPullRequests([alias])));
        } catch (error) {
          console.warn(`Could not read ${alias}, which is no longer open:`, error);
        }
      },
    );

    // Save the open and finished PRs in one transaction. When a PR merges, GitHub can retarget its
    // child to `main`. A read between two transactions would show the merged PR as open and unstacked.
    await this.storage.serialize("review", async () =>
      db.transaction(() => {
        for (const pr of open) {
          const alias = prAlias(repo, pr.number);
          // Another refresh may have saved this PR since the list was requested. Keep the newer copy.
          if ((queryPullRequestRow(db, alias)?.overview_refreshed_at_ms ?? 0) > startedAt) continue;
          storeOverview(db, repo, pr, this.now());
          saveLifecycle(this.storage, this.viewer, alias, { state: "OPEN" }, this.now());
        }
        for (const read of finished)
          saveLifecycle(this.storage, this.viewer, prAlias(repo, read.pr.number), read, this.now());
      })(),
    );
  }

  /** Remember a failed refresh in memory, for at most 128 PRs and repositories. */
  private saveFailure(key: string, error: string): void {
    this.failures.set(key, { error, at: this.now() });
    if (this.failures.size > 128) this.failures.delete(this.failures.keys().next().value!);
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
    const pair = this.github.overviewAndStatus(repo, number);
    const [overview, status, discussion] = await Promise.allSettled([
      pair.overview,
      pair.status,
      this.github.conversation(repo, number),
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
    // Someone may have pushed since the last read. `refresh` moves the PR's threads to the new diff,
    // and tells open tabs to offer it. It reads GitHub again and can fail, so run it after the steps
    // that need only the saved conversation.
    if (saved && overview.status === "fulfilled")
      await this.threadSync.refresh(repo, number, undefined, {
        head: overview.value.head.sha,
        base: overview.value.base.sha,
      });
    for (const result of [overview, status, discussion])
      if (result.status === "rejected") throw result.reason;
  }
}

/** The key of a repository's open-PR refresh in `pending` and `failures`. */
function stackKey(repo: string): string {
  return `stack:${repo.toLowerCase()}`;
}
