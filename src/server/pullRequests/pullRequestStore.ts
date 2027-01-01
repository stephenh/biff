import type { Database } from "bun:sqlite";
import type { PullEvent } from "../../shared/inbox/inbox";
import type { GitHubComment } from "../../shared/discussions/githubComments";
import type {
  PullRequest,
  PullRequestStatus,
  PullRequestSummary,
} from "../../shared/pullRequests/pullRequests";
import { prAlias } from "../../shared/reviewAlias";
import { insertRepository } from "./repositoryUserStore";

/** A saved PR: GitHub's summary, the cached reads, and when each was last refreshed and for whom. */
export interface PullRequestRow {
  id: string;
  number: number;
  title: string;
  url: string;
  repository: string;
  author: string;
  is_draft: number;
  updated_at: string;
  created_at: string | null;
  overview_json: string | null;
  overview_refreshed_at_ms: number | null;
  status_refreshed_at_ms: number | null;
  conversation_refreshed_at_ms: number | null;
  conversation_pr_updated_at: string | null;
  status_viewer: string | null;
  conversation_viewer: string | null;
  refresh_attempted_at_ms: number | null;
  refresh_error: string | null;
  /** Null until the inbox first reads the PR's state from GitHub. */
  state: "OPEN" | "CLOSED" | "MERGED" | null;
  closed_at_ms: number | null;
  merged_at_ms: number | null;
}

/** A review GitHub has for the PR, as Biff saved it. */
export interface SubmittedReview {
  id: number;
  github_id: number;
  commit_sha: string | null;
  comparison_base_sha: string | null;
  submitted_at: string | null;
}

/** One saved PR, or undefined before Biff saw it. */
export function queryPullRequestRow(db: Database, id: string): PullRequestRow | undefined {
  return db.query<PullRequestRow, [string]>("SELECT * FROM prs WHERE id=?").get(id) ?? undefined;
}

/**
 * The saved overview of each open PR in a repository, for finding stacks.
 *
 * It includes PRs that don't concern the reader; the inbox lists only the PRs it tracks.
 */
export function queryOpenPullRequests(db: Database, repo: string): PullRequest[] {
  return db
    .query<{ overview_json: string }, [string]>(
      "SELECT overview_json FROM prs WHERE repository=? AND state='OPEN' AND overview_json IS NOT NULL",
    )
    .all(repo)
    .map((row) => JSON.parse(row.overview_json) as PullRequest);
}

/** Whether Biff has saved the PR. */
export function queryHasPullRequest(db: Database, id: string): boolean {
  return Boolean(db.query("SELECT id FROM prs WHERE id=?").get(id));
}

/**
 * Save a PR's summary from discovery, leaving its saved status and conversation alone.
 *
 * It inserts the PR's repository if it's new, then upserts the PR's summary columns.
 */
export function storeSummary(db: Database, pr: PullRequestSummary): void {
  insertRepository(db, pr.repository.nameWithOwner);
  db.query(`INSERT INTO prs (id, number, title, url, repository, author, is_draft, updated_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET number=excluded.number, title=excluded.title, url=excluded.url, repository=excluded.repository,
        author=excluded.author, is_draft=excluded.is_draft, updated_at=excluded.updated_at, created_at=excluded.created_at`).run(
    prAlias(pr.repository.nameWithOwner, pr.number),
    pr.number,
    pr.title,
    pr.url,
    pr.repository.nameWithOwner,
    pr.author.login,
    Number(pr.isDraft),
    pr.updatedAt,
    pr.createdAt ?? null,
  );
}

/**
 * Save the PR's overview (its REST read), leaving its conversation, read receipts and inbox state alone.
 *
 * It stores the summary as `storeSummary` does, then updates the PR's overview and its refresh time.
 */
export function storeOverview(db: Database, repo: string, pr: PullRequest, at = Date.now()): void {
  const id = prAlias(repo, pr.number);
  const saved = queryPullRequestRow(db, id);
  storeSummary(db, {
    number: pr.number,
    title: pr.title,
    url: pr.html_url,
    repository: { nameWithOwner: repo },
    author: pr.user,
    isDraft: pr.draft,
    updatedAt: pr.updated_at ?? saved?.updated_at ?? new Date(at).toISOString(),
    createdAt: pr.created_at ?? saved?.created_at ?? undefined,
  });
  db.query("UPDATE prs SET overview_json=?,overview_refreshed_at_ms=? WHERE id=?").run(
    JSON.stringify(pr),
    at,
    id,
  );
}

/**
 * The PR's saved status, with approvers from its reviews and the viewer's outstanding request.
 *
 * Missing until Biff first saves a status from GitHub. Callers add the viewer's other personal fields.
 */
export function queryPullRequestStatus(
  db: Database,
  pr: string,
  viewer: string,
): PullRequestStatus | undefined {
  const row = db
    .query<
      {
        head_sha: string | null;
        review_decision: string | null;
        checks: string | null;
        state: PullRequestRow["state"];
      },
      [string]
    >("SELECT head_sha,review_decision,checks,state FROM prs WHERE id=?")
    .get(pr);
  if (row?.head_sha == null) return;
  // Each reviewer's latest decision. Comments keep an earlier decision, and a later approval or
  // dismissal replaces it. I.e. alice approved, then commented: alice is still an approver.
  const decisions = db
    .query<{ login: string; state: string }, [string]>(`SELECT login,state FROM (
      SELECT login,state,ROW_NUMBER() OVER (PARTITION BY lower(login) ORDER BY submitted_at DESC,github_id DESC) AS latest
      FROM pr_reviews WHERE pr_id=? AND state IN ('APPROVED','CHANGES_REQUESTED','DISMISSED') AND remote_deleted_at IS NULL
    ) WHERE latest=1 ORDER BY login`)
    .all(pr);
  const approvers = decisions
    .filter((entry) => entry.state === "APPROVED")
    .map((entry) => entry.login);
  const changeRequesters = decisions
    .filter((entry) => entry.state === "CHANGES_REQUESTED")
    .map((entry) => entry.login);
  return {
    head: row.head_sha,
    // `saveLifecycle` saves the state, so a PR whose state Biff hasn't read yet has none.
    ...(row.state ? { state: row.state } : {}),
    reviewDecision: row.review_decision ?? "",
    checks: row.checks ?? "",
    approvers,
    changeRequesters,
    reviewRequested: queryViewerRequestedAt(db, pr, viewer) !== undefined,
  };
}

/**
 * Save a status GitHub reported, overwriting the last one; only GitHub changes these columns.
 *
 * It doesn't save the status's `state`; `saveLifecycle` does, along with the closure and merge
 * times. The request time is kept only while the request is outstanding. `viewer` is the account the
 * status was read as, and `at` the time it was saved.
 */
export function updateStatus(
  db: Database,
  pr: string,
  status: PullRequestStatus,
  viewer: string,
  at: number,
): void {
  db.query(`UPDATE prs SET head_sha=?,review_decision=?,review_requested_at_ms=?,checks=?,
      status_refreshed_at_ms=?,status_viewer=? WHERE id=?`).run(
    status.head,
    status.reviewDecision,
    status.reviewRequested ? (status.reviewRequestedAt ?? null) : null,
    status.checks,
    at,
    viewer,
    pr,
  );
}

/** Save whether the PR is open, closed or merged, and when it closed and merged. */
export function updateLifecycle(
  db: Database,
  pr: string,
  state: "OPEN" | "CLOSED" | "MERGED",
  closedAtMs: number | null,
  mergedAtMs: number | null,
): void {
  db.query("UPDATE prs SET state=?,closed_at_ms=?,merged_at_ms=? WHERE id=?").run(
    state,
    closedAtMs,
    mergedAtMs,
    pr,
  );
}

/**
 * When GitHub last requested the viewer's review, in epoch ms, while that request is outstanding.
 *
 * Two things answer a request: GitHub drops it once the viewer submits a review, and Biff's Archive
 * removes it. So a review or archive after the request answers it, even when a refresh that started
 * before them still saw the request. I.e. a request at 10:00 and the reader's review or archive at 10:05
 * leave nothing outstanding; a request at 10:10 is outstanding.
 */
export function queryViewerRequestedAt(
  db: Database,
  pr: string,
  viewer: string,
): number | undefined {
  const row = db
    .query<
      { requested_at_ms: number | null; reviewed_at: string | null; archived_at_ms: number | null },
      [string, string]
    >(
      `SELECT p.review_requested_at_ms AS requested_at_ms,
      (SELECT max(r.submitted_at) FROM pr_reviews r WHERE r.pr_id=p.id AND r.login=? COLLATE NOCASE
        AND r.state IS NOT NULL AND r.state!='PENDING' AND r.remote_deleted_at IS NULL) AS reviewed_at,
      (SELECT s.archived_at_ms FROM pr_user_state s WHERE s.id=p.id) AS archived_at_ms
      FROM prs p WHERE p.id=?`,
    )
    .get(viewer, pr);
  if (row?.requested_at_ms == null) return;
  // A review without a parseable time can't be ordered, so the request stands.
  const reviewedAt = Date.parse(row.reviewed_at ?? "");
  const answered =
    reviewedAt >= row.requested_at_ms || (row.archived_at_ms ?? -1) >= row.requested_at_ms;
  return answered ? undefined : row.requested_at_ms;
}

/** Forget which GitHub update the saved conversation matches, so the next sync reads it all. */
export function updateConversationStale(db: Database, pr: string): void {
  db.query("UPDATE prs SET conversation_pr_updated_at=NULL WHERE id=?").run(pr);
}

/** Record the account the conversation was last read as. */
export function updateConversationViewer(db: Database, pr: string, viewer: string): void {
  db.query("UPDATE prs SET conversation_viewer=? WHERE id=?").run(viewer, pr);
}

/** Record when Biff last read the conversation, or only its threads' resolutions. */
export function updateConversationRefreshedAt(db: Database, pr: string, at: number): void {
  db.query("UPDATE prs SET conversation_refreshed_at_ms=? WHERE id=?").run(at, pr);
}

/** Record a conversation import: the GitHub update it matches (null after a partial import) and the reader. */
export function updateConversationImport(
  db: Database,
  pr: string,
  prUpdatedAt: string | null,
  viewer: string,
): void {
  db.query("UPDATE prs SET conversation_pr_updated_at=?,conversation_viewer=? WHERE id=?").run(
    prUpdatedAt,
    viewer,
    pr,
  );
}

/** Record a failed background refresh. */
export function updateRefreshError(db: Database, pr: string, error: string, at: number): void {
  db.query("UPDATE prs SET refresh_error=?,refresh_attempted_at_ms=? WHERE id=?").run(
    error,
    at,
    pr,
  );
}

/** Record a finished background refresh, clearing any earlier error. */
export function updateRefreshSuccess(db: Database, pr: string, at: number): void {
  db.query("UPDATE prs SET refresh_attempted_at_ms=?,refresh_error=NULL WHERE id=?").run(at, pr);
}

/**
 * Upsert a review with its stripped `body`.
 *
 * `stamp` is Biff's change time, or null to keep the row's stamp.
 */
export function upsertReview(
  db: Database,
  pr: string,
  review: GitHubComment,
  body: string,
  stamp: number | null,
): void {
  db.query(`INSERT INTO pr_reviews (pr_id,github_id,login,state,body,has_body,submitted_at,commit_sha,url,biff_changed_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(pr_id,github_id) DO UPDATE SET login=excluded.login,state=excluded.state,body=excluded.body,
      has_body=excluded.has_body,submitted_at=excluded.submitted_at,commit_sha=excluded.commit_sha,url=excluded.url,remote_deleted_at=NULL,
      biff_changed_at_ms=COALESCE(excluded.biff_changed_at_ms,pr_reviews.biff_changed_at_ms)`).run(
    pr,
    review.id,
    review.user.login,
    review.state ?? null,
    body,
    Number(Boolean(body.trim())),
    review.submitted_at ?? null,
    review.commit_id ?? null,
    review.html_url,
    stamp,
  );
}

/** Whether Biff recorded this review at or after `startedAt`. */
export function queryReviewChangedSince(
  db: Database,
  pr: string,
  githubId: number,
  startedAt: number,
): boolean {
  const row = db
    .query<{ biff_changed_at_ms: number | null }, [string, number]>(
      "SELECT biff_changed_at_ms FROM pr_reviews WHERE pr_id=? AND github_id=?",
    )
    .get(pr, githubId);
  return (row?.biff_changed_at_ms ?? -1) >= startedAt;
}

/** The PR's reviews that have a summary, as GitHub comments. */
export function queryReviewComments(db: Database, pr: string): GitHubComment[] {
  return db
    .query<
      {
        github_id: number;
        body: string | null;
        login: string;
        state: string | null;
        submitted_at: string | null;
        commit_sha: string | null;
        url: string | null;
      },
      [string]
    >(
      "SELECT * FROM pr_reviews WHERE pr_id=? AND remote_deleted_at IS NULL AND body IS NOT NULL ORDER BY github_id",
    )
    .all(pr)
    .map((row) => ({
      id: row.github_id,
      body: row.body!,
      user: { login: row.login },
      html_url: row.url ?? "",
      ...(row.state ? { state: row.state } : {}),
      ...(row.submitted_at ? { submitted_at: row.submitted_at } : {}),
      ...(row.commit_sha ? { commit_id: row.commit_sha } : {}),
    }));
}

/** The PR's submitted reviews as inbox events. */
export function queryReviewEvents(db: Database, pr: string): PullEvent[] {
  return db
    .query<
      { github_id: number; login: string; submitted_at: string | null; has_body: number | null },
      [string]
    >(`SELECT github_id,login,submitted_at,has_body FROM pr_reviews
      WHERE pr_id=? AND (state IS NULL OR state!='PENDING') AND remote_deleted_at IS NULL ORDER BY github_id`)
    .all(pr)
    .map((review) => ({
      key: `review:${review.github_id}`,
      actor: review.login,
      at: review.submitted_at ?? "",
      kind: "review",
      ...(review.has_body === null ? {} : { hasBody: Boolean(review.has_body) }),
    }));
}

/**
 * Mark a review deleted when a complete import didn't return it.
 *
 * A review Biff changed at or after `startedAt` stays. `keys` holds `review:<GitHub ID>` for each
 * returned review. Returns false when it left a review alone.
 */
export function updateMissingReviewsDeleted(
  db: Database,
  pr: string,
  keys: Set<string>,
  startedAt: number,
  at: string,
): boolean {
  let complete = true;
  for (const review of db
    .query<{ id: number; github_id: number; biff_changed_at_ms: number | null }, [string]>(
      "SELECT id,github_id,biff_changed_at_ms FROM pr_reviews WHERE pr_id=? AND remote_deleted_at IS NULL",
    )
    .all(pr)) {
    if (keys.has(`review:${review.github_id}`)) continue;
    if ((review.biff_changed_at_ms ?? -1) >= startedAt) complete = false;
    else db.query("UPDATE pr_reviews SET remote_deleted_at=? WHERE id=?").run(at, review.id);
  }
  return complete;
}

/**
 * The reader's latest submitted review on a PR, such as `owner/name/12`.
 *
 * GitHub also creates an empty COMMENTED review for each standalone inline comment. A COMMENTED
 * review counts only when it has a summary or Biff submitted it.
 */
export function queryLatestSubmittedReview(
  db: Database,
  pr: string,
  viewer: string,
): SubmittedReview | null {
  return db
    .query<
      SubmittedReview,
      [string, string]
    >(`SELECT id,github_id,commit_sha,comparison_base_sha,submitted_at FROM pr_reviews
    WHERE pr_id=? AND login=? COLLATE NOCASE AND remote_deleted_at IS NULL
      AND state IN ('APPROVED','CHANGES_REQUESTED','COMMENTED','DISMISSED')
      AND (state!='COMMENTED' OR has_body=1 OR comparison_base_sha IS NOT NULL)
    ORDER BY submitted_at DESC,github_id DESC LIMIT 1`)
    .get(pr, viewer);
}

/** One of the PR's reviews by its GitHub ID. */
export function queryReviewByGitHubId(
  db: Database,
  pr: string,
  githubId: number,
): SubmittedReview | undefined {
  return (
    db
      .query<SubmittedReview, [string, number]>(
        "SELECT * FROM pr_reviews WHERE pr_id=? AND github_id=?",
      )
      .get(pr, githubId) ?? undefined
  );
}

/** Record the base of the comparison a review was submitted against. */
export function updateReviewBase(db: Database, id: number, base: string): void {
  db.query("UPDATE pr_reviews SET comparison_base_sha=? WHERE id=?").run(base, id);
}

/**
 * The reader's latest completed review, or undefined.
 *
 * GitHub also creates empty COMMENTED reviews for standalone inline comments. A comment-only review
 * counts as completed only when it has a summary, when Biff submitted it (`submittedReview`), or
 * when attention already follows it (`followedReview`).
 */
export function queryLatestCompletedReview(
  db: Database,
  pr: string,
  viewer: string,
  submittedReview: number | null,
  followedReview: number | null,
): { id: number; github_id: number; commit_sha: string | null; state: string } | undefined {
  return (
    db
      .query<
        { id: number; github_id: number; commit_sha: string | null; state: string },
        [string, string, number | null, number | null]
      >(`SELECT id,github_id,commit_sha,state FROM pr_reviews
    WHERE pr_id=? AND login=? COLLATE NOCASE AND state IN ('APPROVED','CHANGES_REQUESTED','COMMENTED','DISMISSED') AND remote_deleted_at IS NULL
      AND (state!='COMMENTED' OR has_body=1 OR github_id=? OR id=?)
    ORDER BY github_id DESC LIMIT 1`)
      .get(pr, viewer, submittedReview, followedReview) ?? undefined
  );
}

/** The GitHub ID of a saved review. */
export function queryReviewGitHubId(db: Database, id: number): number | undefined {
  return (
    db.query<{ github_id: number }, [number]>("SELECT github_id FROM pr_reviews WHERE id=?").get(id)
      ?.github_id ?? undefined
  );
}
