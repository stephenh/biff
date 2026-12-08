import { TRPCError } from "@trpc/server";
import { type } from "arktype";
import { retryReviewReconciliation, reviewReconciliation } from "./reconciliationJobs";
import type { SymbolSource } from "../symbols/symbolIndexes";
import { procedure } from "../trpc/init";
import { DurableReviewRef, requestAlias, ReviewRef } from "../trpc/refs";
import type { ReconciliationStatus } from "../../shared/progress/reconciliation";
import type { SymbolIndex } from "../../shared/symbols";

/**
 * A repository-relative source path.
 *
 * The parser builds its temporary paths from basenames, but a path must still never climb out of the repository.
 */
const SourcePath = type("0 < string <= 4096").narrow(
  (path, ctx) =>
    (!path.startsWith("/") && !path.split("/").includes("..") && !/[\0\r\n]/.test(path)) ||
    ctx.mustBe("a repository-relative path"),
);

/**
 * The immutable comparison to index and its changed files. `retry` restarts a failed index.
 *
 * Revisions are commit SHAs, or a Git working-tree capture, never a branch name that could move.
 * Browsers name files only; the server reads their source itself.
 */
const SymbolQuery = type({
  head: type(/^(?:[a-f0-9]{40,64}|worktree:[^\s]{1,200})$/).describe(
    "a commit SHA or worktree capture",
  ),
  "base?": type(/^[a-f0-9]{40,64}$/).describe("a commit SHA"),
  "single?": "boolean",
  "retry?": "boolean",
  files: type({ "+": "delete", path: SourcePath, oldPath: SourcePath }).array().atMostLength(5000),
});

/** Procedures that prepare a review's files, for PRs and local reviews alike. */
export const reviewFileRouter = {
  /** Progress of the shared job that classifies files and moves saved state to this comparison. */
  reconciliation: procedure
    .input(type({ review: DurableReviewRef }))
    .query(async (options): Promise<ReconciliationStatus> => {
      const status = reviewReconciliation(
        options.ctx.services.storage,
        await requestAlias(options.ctx, options.input.review),
      );
      if (!status)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Reopen the review to start reconciliation",
        });
      return status;
    }),

  /** Retry a failed reconciliation of the same comparison. */
  retryReconciliation: procedure
    .input(type({ review: DurableReviewRef }))
    .mutation(async (options): Promise<ReconciliationStatus> => {
      const status = retryReviewReconciliation(
        options.ctx.services.storage,
        await requestAlias(options.ctx, options.input.review),
      );
      if (!status)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Reopen the review to start reconciliation",
        });
      return status;
    }),

  /**
   * Start or poll the symbol index for a comparison; the browser polls until it is complete.
   *
   * The server reads source itself, from the working copy or GitHub, so browsers never send file text.
   */
  symbols: procedure
    .input(type({ review: ReviewRef }).and(SymbolQuery))
    .mutation(async (options): Promise<SymbolIndex> => {
      const input = options.input;
      const review = input.review;
      const symbols = options.ctx.services.symbols;
      const alias = await requestAlias(options.ctx, review);
      const retry = input.retry === true;
      if (!("repo" in review)) {
        const workingCopy = review.workingCopy;
        return symbols.read(
          symbolSource(alias, input, (file) =>
            options.ctx.services.workingCopies.contents(
              workingCopy,
              input.head,
              file.path,
              input.base,
            ),
          ),
          retry,
        );
      }
      const base = input.base;
      if (!base || !/^[a-f0-9]{40}$/.test(input.head) || !/^[a-f0-9]{40}$/.test(base))
        throw new Error("Invalid PR symbol comparison");
      const fileSources = options.ctx.services.fileSources;
      const github = options.ctx.services.github;
      const single = input.single === true;
      return symbols.read(
        {
          ...symbolSource(alias, input, (file) =>
            fileSources.contents(review.repo, input.head, base, file.path, file.oldPath, single),
          ),
          fileRevision: async (file) => {
            const comparison = await github.comparison(review.repo, input.head, base, single);
            const blob = comparison.blobs[file.path];
            // The old side is `oldPath` at `before`, and the new side is the blob, so a push that
            // changes neither keeps this revision. I.e. `["blob", "3b4b06e…", "modified:b404e9a…"]`.
            return blob && JSON.stringify(["blob", comparison.before, blob]);
          },
        },
        retry,
      );
    }),
};

/** The index job for one comparison. Its revision names the exact head, base, and single-commit choice. */
function symbolSource(
  alias: string,
  query: typeof SymbolQuery.infer,
  load: SymbolSource["load"],
): SymbolSource {
  const revision = JSON.stringify([query.head, query.base ?? null, query.single === true]);
  return { alias, revision, files: query.files, load };
}
