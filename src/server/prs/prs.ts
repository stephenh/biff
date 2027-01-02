import type { Database } from "bun:sqlite";
import type { Commit, PullRequest, PullRequestSummary } from "../../shared/prs/prs";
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
 * GitHub's read has only the number of commits. So unless the caller adds `savedCommits`, it keeps the
 * ones already saved while the head and base stay the same.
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
  const previous = saved?.overview_json
    ? (JSON.parse(saved.overview_json) as PullRequest)
    : undefined;
  const sameDiff = previous?.head.sha === pr.head.sha && previous.base.sha === pr.base.sha;
  const savedCommits =
    pr.savedCommits?.map(slimCommit) ?? (sameDiff ? previous.savedCommits : undefined);
  updateOverview(db, id, { ...pr, savedCommits }, at);
}

/** A commit without the rest of GitHub's answer, such as its author's profile and signature. */
function slimCommit(entry: Commit): Commit {
  const { message, author } = entry.commit;
  return {
    sha: entry.sha,
    commit: { message, author: { name: author.name, date: author.date } },
  };
}
