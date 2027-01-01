/**
 * A PR as GitHub's GraphQL API names its fields, such as `isDraft` and `repository.nameWithOwner`.
 *
 * The inbox finds PRs with one GraphQL search, which returns this shape, and `prs` saves it as the
 * PR's summary. Inbox rows extend it. See `PullRequest` for why a second shape exists.
 */
export interface PullRequestSummary {
  number: number;
  title: string;
  url: string;
  repository: { nameWithOwner: string };
  author: { login: string };
  isDraft: boolean;
  updatedAt: string;
  createdAt?: string;
}
/**
 * A PR's overview, as GitHub's REST API `pulls/<number>` returns it, such as `draft` and `html_url`.
 *
 * Biff reads this endpoint for a PR page and before writes, because it has the head and base SHAs
 * and refs. The inbox's GraphQL search converts its results to this shape too (`pullRequestRead`),
 * so the saved overview in `prs.overview_json` always has one shape.
 *
 * The two types mirror GitHub's two APIs. The inbox needs GraphQL, which finds a tab's PRs and
 * their statuses in one search, and the reads of a single PR use REST.
 */
export interface PullRequest {
  updated_at?: string;
  created_at?: string;
  changed_files?: number;
  number: number;
  title: string;
  body: string;
  html_url: string;
  state: string;
  draft: boolean;
  user: { login: string };
  /**
   * `repo` is the repository that holds the branch: a fork, or the PR's own repository. It's null
   * when the fork was deleted, and missing from overviews Biff saved before it read this field.
   */
  head: { sha: string; ref: string; repo?: { full_name: string } | null };
  base: { sha: string; ref: string };
  /**
   * The PR's commits at this head, oldest first. Only Biff's saved overview has them, from the sync
   * that saved this head's diff. `PullRequestDiff` gives them to the browser. GitHub's own `commits`
   * field is a count.
   */
  savedCommits?: Commit[];
}
export interface Commit {
  sha: string;
  commit: { message: string; author: { name: string; date: string } };
}
export interface PullRequestDiff {
  reconciliation?: boolean;
  pr: PullRequest;
  commits: Commit[];
  patch: string;
  commit: string;
  /**
   * The changed lines that belong to imports, by path, as `side:line`; see `ImportClassifiedFile`.
   *
   * It's undefined for one commit's diff, where the browser reads source to find the imports. It's
   * empty for a whole diff that Biff hasn't classified yet.
   * I.e. `{ "src/a.ts": ["LEFT:4", "RIGHT:4"] }`.
   */
  importLines?: Record<string, string[]>;
}
/** A PR's review and CI status for its current head, as Biff saved it from GitHub. */
export interface PullRequestStatus {
  head: string;
  /** Missing from statuses Biff saved before it read the PR's state. */
  state?: "OPEN" | "CLOSED" | "MERGED";
  reviewDecision: string;
  /**
   * Each reviewer whose latest decision approves, from Biff's saved reviews.
   *
   * GitHub's status read leaves it out; `queryPullRequestStatus` adds it.
   */
  approvers?: string[];
  changeRequesters?: string[];
  checks: string;
  reviewRequested?: boolean;
  /** When GitHub last requested the viewer's review, in epoch ms, while that request is outstanding. */
  reviewRequestedAt?: number;
  viewerHasApproved?: boolean;
  viewerRequestedChanges?: boolean;
  viewerReReviewRequested?: boolean;
  viewerNewChanges?: boolean;
  newChangesVersion?: number;
  previousReviewState?: string;
}
export interface FailedCheck {
  name: string;
  url: string;
}
export interface StackPosition {
  position: number;
  total: number;
  pulls: StackedPullRequest[];
}
/** One PR in a stack, with its hunk progress and unread threads for its row in the stack list. */
export interface StackedPullRequest {
  number: number;
  title: string;
  /** Missing when Biff hasn't compared the PR at its saved head and base. */
  progress?: { reviewed: number; total: number };
  /** How many threads have an unread message, either on GitHub or from an agent in Biff. */
  unreadThreads: number;
}
export interface MentionUser {
  login: string;
  name: string | null;
}
/**
 * A PR resource's refresh state: when its saved copy was last refreshed, whether a refresh is
 * running, and the last refresh error.
 *
 * A read with no `data` never means the PR or its discussion is empty; see `CachedRead`.
 */
export interface RefreshState {
  updatedAt: number | null;
  refreshing: boolean;
  error?: string;
}
/**
 * A PR's saved data and its refresh state.
 *
 * `data` is missing until Biff first saves it from GitHub. A stack read also omits it when the
 * browser should keep showing its last stack; see `PullRequestReads.stack`.
 */
export interface CachedRead<T> {
  data?: T;
  sync: RefreshState;
}
