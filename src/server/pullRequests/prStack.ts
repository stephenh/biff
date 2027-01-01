import type { StackedPullRequest, StackPosition } from "../../shared/pullRequests/pullRequests";
import type { Database } from "bun:sqlite";
import { queryPrHunkProgress } from "../stores/logicalHunkStore";
import { queryReviewByAlias } from "../stores/reviewStore";
import { prAlias } from "../../shared/reviews/reviewAliases";
import { unreadThreadCount } from "./conversation";
import { queryOpenPullRequests } from "../stores/prStore";

interface Branch {
  ref: string;
  repo: { full_name: string } | null;
}
export interface StackPullRequest {
  number: number;
  title: string;
  base: Branch;
  head: Branch;
}

/**
 * Where a PR sits in its stack of open PRs, with each PR's review progress and unread threads.
 *
 * It's null when the PR isn't stacked, and undefined when Biff hasn't saved the PR as open. The
 * browser polls this every few seconds, so it must not call GitHub or download a diff.
 */
export function prStack(
  db: Database,
  viewer: string,
  repo: string,
  number: number,
): StackPosition | null | undefined {
  const pulls = new Map(queryOpenPullRequests(db, repo).map((pr) => [pr.number, pr]));
  if (!pulls.has(number)) return undefined;
  // A PR's base branch is always in the PR's own repository. An overview saved before Biff read
  // `head.repo` lacks it, so the PR looks unstacked until the next refresh.
  const stack = stackPosition(
    [...pulls.values()].map((pr) => ({
      number: pr.number,
      title: pr.title,
      base: { ref: pr.base.ref, repo: { full_name: repo } },
      head: { ref: pr.head.ref, repo: pr.head.repo ?? null },
    })),
    number,
  );
  if (!stack) return null;

  return {
    ...stack,
    pulls: stack.pulls.map((entry) => {
      const pr = pulls.get(entry.number)!;
      const alias = prAlias(repo, entry.number);
      // Biff may not have created a review for this PR, such as when the reader has never opened it.
      // Without one, the PR has no progress.
      const review = queryReviewByAlias(db, alias);
      const progress = review && queryPrHunkProgress(db, review.id, pr.head.sha, pr.base.sha);
      return {
        ...entry,
        ...(progress ? { progress } : {}),
        unreadThreads: unreadThreadCount(db, alias, viewer, pr.user.login, review?.id),
      };
    }),
  };
}

/**
 * Find the selected PR's linear stack; fork repositories must match too.
 *
 * Keep its shared ancestors, but stop at the next split instead of choosing a branch.
 * Each child after that split has its own stack and never includes its siblings.
 */
export function stackPosition(
  pulls: StackPullRequest[],
  number: number,
): {
  position: number;
  total: number;
  pulls: Pick<StackedPullRequest, "number" | "title">[];
} | null {
  const selected = pulls.find((pr) => pr.number === number);
  if (!selected) return null;
  const ancestors: StackPullRequest[] = [];
  const seen = new Set([number]);
  let current = selected;

  // I.e. C targets B's branch and B targets A's branch: C is position 3 in A → B → C.
  while (true) {
    const parents = pulls.filter((pr) => sameBranch(pr.head, current.base));
    if (!parents.length) break;
    if (parents.length !== 1 || seen.has(parents[0].number)) return null;
    current = parents[0];
    ancestors.push(current);
    seen.add(current.number);
  }

  const ordered = [...ancestors.reverse(), selected];
  const position = ordered.length;
  current = selected;

  // I.e. A → B with B → C and B → D: A/B see A → B; C sees A → B → C.
  while (true) {
    const children = pulls.filter((pr) => sameBranch(pr.base, current.head));
    if (children.length !== 1) break;
    if (seen.has(children[0].number)) return null;
    current = children[0];
    seen.add(current.number);
    ordered.push(current);
  }

  return ordered.length > 1
    ? {
        position,
        total: ordered.length,
        pulls: ordered.map((pr) => ({ number: pr.number, title: pr.title })),
      }
    : null;
}

/** Deleted fork repositories cannot establish a reliable branch relationship. */
function sameBranch(left: Branch, right: Branch): boolean {
  return Boolean(
    left.repo &&
    right.repo &&
    left.repo.full_name.toLowerCase() === right.repo.full_name.toLowerCase() &&
    left.ref === right.ref,
  );
}
