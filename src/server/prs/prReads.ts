import type {
  CachedRead,
  PullRequest,
  PullRequestStatus,
  RefreshState,
  StackPosition,
} from "../../shared/prs/prs";
import type { Conversation } from "../../shared/reviews/githubComments";
import type { Storage } from "../database/storage";
import { readConversation } from "./prConversation";
import { queryPullRequestRow, queryPullRequestStatus } from "../stores/prStore";
import type { PullRequestSync } from "./prSync";
import { viewerReviewStatus } from "../../shared/prs/inbox/pullRequestStatus";
import { newChangesStatus } from "./prUserState";
import { prAlias } from "../../shared/reviews/reviewAliases";
import { prStack } from "./prStack";

/** Each cached PR read and the type it serves. */
export interface CachedPrReads {
  overview: PullRequest;
  status: PullRequestStatus;
  conversation: Conversation;
}
type Resource = keyof CachedPrReads;
type Snapshot = CachedPrReads[Resource];

/**
 * Answer the PR page's reads from SQLite at once, and ask `PullRequestSync` for a refresh when they're old.
 */
export class PullRequestReads {
  constructor(
    private storage: Storage,
    private viewer: string,
    private sync: PullRequestSync,
  ) {}

  /**
   * One of a PR's saved reads, from SQLite, and the state of its refresh from GitHub.
   *
   * It never waits for GitHub. `data` is missing until Biff has saved the resource, so the browser
   * shows it as loading rather than empty. The status and the conversation count only when they
   * were read as the current viewer; the overview is the same for everyone.
   *
   * It also starts a background refresh when the resource is at least a minute old, unless the
   * last refresh failed less than two minutes ago. The browser sends `force` on Retry, and after the
   * reader posts a comment. It skips both waits and downloads the whole conversation. I.e. a status saved three minutes ago answers at once with `refreshing: true`.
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
    const sameViewer =
      (resource === "status" ? row?.status_viewer : row?.conversation_viewer)?.toLowerCase() ===
      viewer.toLowerCase();
    // The overview is the same for every viewer; status and the conversation are the viewer's.
    const updatedAt =
      resource === "overview" || sameViewer ? row?.[`${resource}_refreshed_at_ms`] : undefined;
    let data: Snapshot | undefined;
    // The page polls this, and a PR can have hundreds of commits, so leave them to `pr.openDiff`.
    if (resource === "overview" && row?.overview_json)
      data = { ...(JSON.parse(row.overview_json) as PullRequest), savedCommits: undefined };
    if (resource === "status" && sameViewer) {
      const status = queryPullRequestStatus(this.storage.db, row, viewer);
      if (status)
        data = {
          ...status,
          ...viewerReviewStatus(status, viewer),
          ...newChangesStatus(this.storage.db, alias),
        };
    }
    if (resource === "conversation" && row?.conversation_refreshed_at_ms)
      data = readConversation(this.storage, alias, viewer, sameViewer);
    if (force) void this.sync.refresh(repo, number, true);
    else this.sync.refreshIfStale(repo, number, updatedAt);
    const { refreshing, failure } = this.sync.refreshState(repo, number);
    const sync: RefreshState = {
      updatedAt: updatedAt ?? null,
      refreshing,
      ...(failure ? { error: failure.error } : {}),
    };
    // The branches above choose the snapshot by `resource`, which TypeScript cannot follow through `R`.
    return { ...(data ? { data: data as CachedPrReads[R] } : {}), sync };
  }

  /**
   * The PR's stack, from SQLite, and the state of its refresh from GitHub. It never waits for GitHub.
   *
   * It starts a refresh only for `force`, which the reader's Retry sends. Refreshing a PR also refreshes
   * its stack; see `PullRequestSync.refresh`.
   */
  stack(repo: string, number: number, force = false): CachedRead<StackPosition | null> {
    if (force) this.sync.refreshOpenPullRequests(repo);
    const { refreshing, failure } = this.sync.openPullRequestsState(repo);
    const error = failure?.error;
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
}
