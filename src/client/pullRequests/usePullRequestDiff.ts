import type { FileDiffContentsLoader } from "@pierre/diffs";
import type { PullRequestRef } from "../../shared/reviews/reviews";
import type { PullRequestDiff } from "../../shared/pullRequests/pullRequests";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import { resourceLabel, useResource } from "../resources/resource";
import { trpc } from "../resources/trpc";

/** Load the PR diff on desktop or mobile. For all changes, also start reconciliation. */
export function usePullRequestDiff(pr: PullRequestRef, commit = "all") {
  return useResource<PullRequestDiff>({
    key: `${reviewAlias(pr)}/review?commit=${encodeURIComponent(commit)}`,
    label: resourceLabel("Load review", pr),
    load: (signal) => trpc.pr.openDiff.query({ pr, commit }, { signal }),
  });
}

/** Load context and symbols against the same SHAs even after a new push. */
export function pullRequestSources(pr: PullRequestRef, diff: PullRequestDiff) {
  const comparison = {
    head: diff.commit === "all" ? diff.pr.head.sha : diff.commit,
    base: diff.pr.base.sha,
    single: diff.commit !== "all",
  };
  function loadDiffFiles(file: Parameters<FileDiffContentsLoader>[0]) {
    return trpc.pr.contents.mutate({
      pr,
      ...comparison,
      path: file.name,
      oldPath: file.prevName ?? file.name,
    });
  }
  return { loadDiffFiles, symbolSource: { review: pr, ...comparison } };
}
