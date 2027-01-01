import type { Database } from "bun:sqlite";
import type { PullEvent } from "../../shared/prs/inbox/inbox";
import type { GitHubComment } from "../../shared/reviews/githubComments";

/** A review GitHub has for the PR, as Biff saved it. */
export interface PrReviewRow {
  /** Biff uses this local row ID for foreign keys such as pr_user_state.last_review_id. */
  id: number;
  /** GitHub sends this ID in both the submission receipt and subsequent imports. */
  github_id: number;
  commit_sha: string | null;
  comparison_base_sha: string | null;
  submitted_at: string | null;
}

// GitHub assigns IDs when a review starts, so the last review to arrive can have a lower ID.
// Prefer known submission times and break ties by ID, including when GitHub omitted both times.
const latestReviewOrder = "submitted_at DESC,github_id DESC";

/** Each reviewer's latest decision. A later comment leaves an earlier approval in effect. */
export function queryLatestDecisions(db: Database, pr: string): { login: string; state: string }[] {
  return db
    .query<{ login: string; state: string }, [string]>(`SELECT login,state FROM (
      SELECT login,state,ROW_NUMBER() OVER (PARTITION BY lower(login) ORDER BY ${latestReviewOrder}) AS latest
      FROM pr_reviews WHERE pr_id=? AND state IN ('APPROVED','CHANGES_REQUESTED','DISMISSED') AND remote_deleted_at IS NULL
    ) WHERE latest=1 ORDER BY login`)
    .all(pr);
}

/**
 * Upsert a review with its stripped `body`. Keep the known submission time when GitHub omits it
 * so a repeated receipt or import cannot move the review behind an earlier one.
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
      has_body=excluded.has_body,submitted_at=COALESCE(excluded.submitted_at,pr_reviews.submitted_at),
      commit_sha=excluded.commit_sha,url=excluded.url,remote_deleted_at=NULL,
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
 * GitHub may have read the page before Biff submitted a review. Keep receipts from `startedAt`
 * onward and return false so the caller retries the import.
 */
export function updateMissingReviewsDeleted(
  db: Database,
  pr: string,
  githubIds: Set<number>,
  startedAt: number,
  at: string,
): boolean {
  let complete = true;
  for (const review of db
    .query<{ id: number; github_id: number; biff_changed_at_ms: number | null }, [string]>(
      "SELECT id,github_id,biff_changed_at_ms FROM pr_reviews WHERE pr_id=? AND remote_deleted_at IS NULL",
    )
    .all(pr)) {
    if (githubIds.has(review.github_id)) continue;
    if ((review.biff_changed_at_ms ?? -1) >= startedAt) complete = false;
    else db.query("UPDATE pr_reviews SET remote_deleted_at=? WHERE id=?").run(at, review.id);
  }
  return complete;
}

/**
 * The reader's latest submitted review on a PR, such as `owner/name/12`.
 *
 * GitHub creates an empty COMMENTED review for each standalone inline comment. Those comments
 * shouldn't reset the reader's “since review” comparison. Count an empty COMMENTED review
 * only when Biff saved its comparison base at submission.
 */
export function queryLatestSubmittedReview(
  db: Database,
  pr: string,
  viewer: string,
): PrReviewRow | null {
  return db
    .query<
      PrReviewRow,
      [string, string]
    >(`SELECT id,github_id,commit_sha,comparison_base_sha,submitted_at FROM pr_reviews
    WHERE pr_id=? AND login=? COLLATE NOCASE AND remote_deleted_at IS NULL
      AND state IN ('APPROVED','CHANGES_REQUESTED','COMMENTED','DISMISSED')
      AND (state!='COMMENTED' OR has_body=1 OR comparison_base_sha IS NOT NULL)
    ORDER BY ${latestReviewOrder} LIMIT 1`)
    .get(pr, viewer);
}

/** One of the PR's reviews by its GitHub ID. */
export function queryReviewByGitHubId(
  db: Database,
  pr: string,
  githubId: number,
): PrReviewRow | undefined {
  return (
    db
      .query<PrReviewRow, [string, number]>(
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
 * The reader's latest completed review, or undefined when the reader hasn't completed one.
 * Keep the followed review in the ordering even after GitHub deletes it. Otherwise a refresh
 * could restore Waiting for an older review or clear new changes a second time.
 *
 * A standalone inline comment shouldn't clear new changes. Count an empty COMMENTED review only
 * if Biff just submitted it or already follows it. `submittedReview` is GitHub's receipt ID;
 * `followedReview` is the local row ID from pr_user_state. Pass null for either missing ID.
 */
export function queryLatestCompletedReview(
  db: Database,
  pr: string,
  viewer: string,
  submittedReview: number | null,
  followedReview: number | null,
): Pick<PrReviewRow, "id" | "commit_sha"> | undefined {
  return (
    db
      .query<
        Pick<PrReviewRow, "id" | "commit_sha">,
        [string, string, number | null, number | null]
      >(`SELECT id,commit_sha FROM pr_reviews
    WHERE pr_id=? AND login=? COLLATE NOCASE AND (id=? OR (
      remote_deleted_at IS NULL AND state IN ('APPROVED','CHANGES_REQUESTED','COMMENTED','DISMISSED')
      AND (state!='COMMENTED' OR has_body=1 OR github_id=?)))
    ORDER BY ${latestReviewOrder} LIMIT 1`)
      .get(pr, viewer, followedReview, submittedReview) ?? undefined
  );
}
