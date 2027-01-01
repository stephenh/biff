import type { Database } from "bun:sqlite";
import type { PullRequest, PullRequestSummary } from "../../shared/pullRequests/pullRequests";
import { prAlias } from "../../shared/reviews/reviewAliases";
import { insertRepository } from "../stores/repositoryStore";
import { queryPullRequestRow, upsertSummary, updateOverview } from "../stores/prStore";

/**
 * Save a PR's summary from discovery, leaving its saved status and conversation alone.
 *
 * It inserts the PR's repository if it's new, then upserts the PR's summary columns.
 */
export function storeSummary(db: Database, pr: PullRequestSummary): void {
  insertRepository(db, pr.repository.nameWithOwner);
  upsertSummary(db, pr);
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
  updateOverview(db, id, pr, at);
}
