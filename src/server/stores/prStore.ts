import type { Database } from "bun:sqlite";
import type { PullRequest, PullRequestStatus, PullRequestSummary } from "../../shared/prs/prs";
import { prAlias } from "../../shared/reviews/reviewAliases";
import { queryLatestDecisions } from "./prReviewStore";

/** A saved PR: GitHub's summary, the cached reads, and when each was last refreshed and for whom. */
export interface PrRow {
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
  // `head_sha`, `review_decision` and `checks` are null until Biff saves GitHub's first status.
  head_sha: string | null;
  review_decision: string | null;
  checks: string | null;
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

/** One saved PR, or undefined before Biff saw it. */
export function queryPullRequestRow(db: Database, id: string): PrRow | undefined {
  return db.query<PrRow, [string]>("SELECT * FROM prs WHERE id=?").get(id) ?? undefined;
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

/** The PR's saved overview, or undefined before Biff saved one. */
export function queryPullRequestOverview(db: Database, id: string): PullRequest | undefined {
  const row = queryPullRequestRow(db, id);
  return row?.overview_json ? (JSON.parse(row.overview_json) as PullRequest) : undefined;
}

/** Whether Biff has saved the PR. */
export function queryHasPullRequest(db: Database, id: string): boolean {
  return Boolean(db.query("SELECT id FROM prs WHERE id=?").get(id));
}

/** Save the summary for a known repository without changing the PR's status or conversation. */
export function upsertSummary(db: Database, pr: PullRequestSummary): void {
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

/** Record the overview and when Biff refreshed it. */
export function updateOverview(db: Database, id: string, pr: PullRequest, at: number): void {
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
  row: PrRow | undefined,
  viewer: string,
): PullRequestStatus | undefined {
  if (row?.head_sha == null) return;
  const decisions = queryLatestDecisions(db, row.id);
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
    reviewRequested: queryViewerRequestedAt(db, row.id, viewer) !== undefined,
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
