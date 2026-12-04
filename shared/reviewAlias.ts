/** A PR, or a local review in a registered working copy, as procedures and the browser name them. */
export type AliasedReview = { repo: string; number: number } | { workspace: string; id: string };

/**
 * The alias that names a review: `owner/name/12` for a PR, or `jj/<workspace>/<review>` for a local review.
 *
 * The server maps aliases to review lifetimes through `review_aliases`. The browser keys its caches,
 * save queues, and drafts by the same string, so one review has one key in both places.
 * GitHub repository names are case-insensitive, so `Acme/App/12` and `acme/app/12` are the same PR.
 */
export function reviewAlias(review: AliasedReview): string {
  return "repo" in review
    ? `${review.repo.toLowerCase()}/${review.number}`
    : `jj/${review.workspace}/${review.id}`;
}
