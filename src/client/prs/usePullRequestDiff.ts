import { useMemo } from "react";
import type { FileDiffContentsLoader } from "@pierre/diffs";
import type { PullRequestRef } from "../../shared/reviews/reviews";
import type { PullRequestDiff } from "../../shared/prs/prs";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import { resourceLabel, useResource } from "../resources/resource";
import { trpc } from "../resources/trpc";

/** Load the PR's saved diff, or one commit's diff from GitHub, on desktop or mobile. */
export function usePullRequestDiff(pr: PullRequestRef, commit = "all") {
  return useResource<PullRequestDiff>({
    key: `${reviewAlias(pr)}/review?commit=${encodeURIComponent(commit)}`,
    label: resourceLabel("Load review", pr),
    load: (signal) => trpc.pr.openDiff.query({ pr, commit }, { signal }),
  });
}

/** Load context and symbols against the same SHAs even after a new push. */
export function usePullRequestSources(pr: PullRequestRef, diff: PullRequestDiff) {
  return useMemo(() => {
    const comparison = {
      head: diff.commit === "all" ? diff.pr.head.sha : diff.commit,
      base: diff.pr.base.sha,
      single: diff.commit !== "all",
    };
    let oldSide: Promise<string> | undefined;

    /** Find the diff's old side once for all of its files. After a failure, the next file asks again. */
    function readOldSide(): Promise<string> {
      oldSide ??= trpc.pr.oldSide.query({ pr, ...comparison }).catch((cause: unknown) => {
        oldSide = undefined;
        throw cause;
      });
      return oldSide;
    }

    /** Load both versions of one file. */
    async function loadDiffFiles(file: Parameters<FileDiffContentsLoader>[0]) {
      return trpc.pr.contents.mutate({
        pr,
        head: comparison.head,
        before: await readOldSide(),
        path: file.name,
        oldPath: file.prevName ?? file.name,
      });
    }

    return { loadDiffFiles, symbolSource: { review: pr, ...comparison } };
  }, [reviewAlias(pr), diff]);
}
