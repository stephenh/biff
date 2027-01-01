import { type } from "arktype";
import { procedure } from "../trpc/init";
import { PullRequestRef } from "../trpc/refs";
import { PathOrRevision } from "../trpc/schemas";
import type { FileDiffLoadedFiles } from "@pierre/diffs";

/** Procedures for one GitHub PR's files. */
export const prFileRouter = {
  /**
   * The commit with the old side of a diff, from GitHub: the parent of `head` when `single` is set,
   * or else the commit where the PR forked from `base`.
   *
   * GitHub's answer carries the whole diff, so the browser asks once per diff, then passes the commit
   * to `contents` for each file.
   */
  oldSide: procedure
    .input(
      type({ pr: PullRequestRef, head: PathOrRevision, base: PathOrRevision, single: "boolean" }),
    )
    .query(async (options): Promise<string> => {
      const { pr, head, base, single } = options.input;
      const comparison = await options.ctx.services.github.comparison(pr.repo, head, base, single);
      return comparison.before;
    }),

  /**
   * Both versions of one file in a diff, from GitHub: `oldPath` at `before`, and `path` at `head`.
   *
   * The browser asks only when the reader needs more than the diff shows, or opens one commit.
   */
  contents: procedure
    .input(
      type({
        pr: PullRequestRef,
        head: PathOrRevision,
        before: PathOrRevision,
        path: PathOrRevision,
        oldPath: PathOrRevision,
      }),
    )
    .mutation((options): Promise<FileDiffLoadedFiles> => {
      const { pr, head, before, path, oldPath } = options.input;
      return options.ctx.services.github.contents(pr.repo, head, before, path, oldPath);
    }),
};
