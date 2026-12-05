import { type } from "arktype";
import { procedure } from "../trpc/init";
import { PullRequestRef } from "../trpc/refs";
import { PathOrRevision } from "../trpc/schemas";
import type { FileDiffLoadedFiles } from "@pierre/diffs";

/** Procedures for one GitHub PR's files. */
export const prFileRouter = {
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
      return options.ctx.services.fileSources.contents(
        input.pr.repo,
        input.head,
        input.base,
        input.path,
        input.oldPath,
        input.single === true,
      );
    }),
};
