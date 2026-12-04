import { type } from "arktype";
import { TRPCError } from "@trpc/server";
import { procedure } from "./init";
import { PullRequestRef } from "./refs";
import { PathOrRevision } from "./schemas";
import type { FileDiffLoadedFiles } from "@pierre/diffs";
import type { ViewedFiles } from "../../shared/types";

/** Procedures for one GitHub PR's files and Viewed flags. */
export const prFileProcedures = {
  /** Both versions of one file in the comparison. `single` compares one commit with its parent. */
  contents: procedure
    .input(
      type({
        pr: PullRequestRef,
        head: PathOrRevision,
        base: PathOrRevision,
        path: PathOrRevision,
        oldPath: PathOrRevision,
        "single?": "boolean",
      }),
    )
    .mutation((options): Promise<FileDiffLoadedFiles> => {
      const input = options.input;
      return options.ctx.services.github.contents(
        input.pr.repo,
        String(input.pr.number),
        input.head,
        input.base,
        input.path,
        input.oldPath,
        input.single === true,
      );
    }),

  /** GitHub's Viewed flags, with the background sync's progress and failures when it is running. */
  viewed: procedure
    .input(type({ pr: PullRequestRef }))
    .query(async (options): Promise<ViewedFiles> => {
      const input = options.input;
      return (
        options.ctx.services.githubViewedSync?.status(
          `${input.pr.repo.toLowerCase()}/${input.pr.number}`,
        ) ?? (await options.ctx.services.github.viewedFiles(input.pr.repo, String(input.pr.number)))
      );
    }),

  /** Retry syncing Viewed flags to GitHub, then answer the sync's status. */
  retryViewedSync: procedure
    .input(type({ pr: PullRequestRef }))
    .mutation(async (options): Promise<ViewedFiles | undefined> => {
      const sync = options.ctx.services.githubViewedSync;
      if (!sync)
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "GitHub Viewed sync is unavailable",
        });
      const pr = `${options.input.pr.repo.toLowerCase()}/${options.input.pr.number}`;
      await sync.retry(pr);
      return sync.status(pr);
    }),
};
