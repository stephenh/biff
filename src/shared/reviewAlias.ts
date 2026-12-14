/** A PR, or a local review in a registered working copy, as procedures and the browser name them. */
export type AliasedReview = { repo: string; number: number } | { workingCopy: string; id: string };

/**
 * The alias that names a review: `owner/name/12` for a PR, or `jj/<workingCopy>/<review>` for a local review.
 *
 * The server maps aliases to reviews through `review_aliases`. The browser keys its resources,
 * Activity entries and drafts by the same string, so one review has one key in both places.
 * The `jj/` prefix is historical: Git working copies use it too, so existing aliases stay valid.
 * GitHub repository names are case-insensitive, so `Acme/App/12` and `acme/app/12` are the same PR
 * and have the same alias.
 */
export function reviewAlias(review: AliasedReview): string {
  return "repo" in review
    ? prAlias(review.repo, review.number)
    : `jj/${review.workingCopy}/${review.id}`;
}

/** A PR's alias, such as `acme/app/12`, from its repository and number. */
export function prAlias(repo: string, number: number): string {
  return `${repo.toLowerCase()}/${number}`;
}

/** Accept GitHub PR links, including links copied from the Files changed tab or a comment. */
export function githubPullRequest(url: string) {
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)(?:[/?#].*)?$/.exec(
    url.trim(),
  );
  if (!match || !Number.isSafeInteger(Number(match[2]))) return;
  // Browsers would normalize these segments away in the Biff link.
  if (match[1].split("/").some((part) => part === "." || part === "..")) return;
  return { repo: match[1], number: Number(match[2]) };
}

/**
 * The repository and number a PR alias names, in the form GitHub calls take.
 *
 * I.e. `acme/app/12` is `{ repo: "acme/app", number: 12 }`.
 */
export function parsePrAlias(alias: string): { repo: string; number: number } {
  const slash = alias.lastIndexOf("/");
  return { repo: alias.slice(0, slash), number: Number(alias.slice(slash + 1)) };
}
