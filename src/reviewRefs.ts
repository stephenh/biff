import type { PullRequestRef, ReviewRef, WorkspaceReviewRef } from "../server/trpc/refs";

/**
 * Parse the endpoint strings components still pass around into typed review references.
 *
 * I.e. `/api/github/pr/acme/app/12` is `{ repo: "acme/app", number: 12 }`, and
 * `/api/workspaces/ws1/changes/<id>` is `{ workspace: "ws1", id: "<id>" }`. This bridges the
 * tRPC migration: once callers hold references instead of URLs, it can go.
 */
export function reviewRef(endpoint: string): ReviewRef | undefined {
  return pullRequestRef(endpoint) ?? workspaceReviewRef(endpoint);
}

/** The PR an endpoint names, or undefined for local reviews. */
export function pullRequestRef(endpoint: string): PullRequestRef | undefined {
  const match = /^\/api\/github\/pr\/([^/]+)\/([^/]+)\/(\d+)$/.exec(endpoint);
  return match
    ? {
        repo: `${decodeURIComponent(match[1])}/${decodeURIComponent(match[2])}`,
        number: Number(match[3]),
      }
    : undefined;
}

/** The review an endpoint names, for procedures that serve PRs and local reviews alike. */
export function requireReviewRef(endpoint: string): ReviewRef {
  const ref = reviewRef(endpoint);
  if (!ref) throw new Error(`Not a review endpoint: ${endpoint}`);
  return ref;
}

/** The PR an inbox item ID names, such as `acme/app/12`. */
export function inboxPullRequestRef(id: string): PullRequestRef {
  const ref = pullRequestRef(`/api/github/pr/${id}`);
  if (!ref) throw new Error(`Invalid PR ${id}`);
  return ref;
}

/** The PR an endpoint names, for actions that only exist on GitHub PRs. */
export function requirePullRequestRef(endpoint: string): PullRequestRef {
  const ref = pullRequestRef(endpoint);
  if (!ref) throw new Error("This action is only available on GitHub PRs.");
  return ref;
}

/** The agent review session an endpoint names, such as `/api/reviews/<uuid>`, or undefined for other reviews. */
export function agentReviewId(endpoint: string): string | undefined {
  return /^\/api\/reviews\/([a-f0-9-]{36})$/.exec(endpoint)?.[1];
}

/** The local review an endpoint names, or undefined for PRs. */
export function workspaceReviewRef(endpoint: string): WorkspaceReviewRef | undefined {
  const match = /^\/api\/workspaces\/([^/]+)\/changes\/([^/]+)$/.exec(endpoint);
  return match
    ? { workspace: decodeURIComponent(match[1]), id: decodeURIComponent(match[2]) }
    : undefined;
}
