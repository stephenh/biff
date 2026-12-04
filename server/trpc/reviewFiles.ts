import { TRPCError } from "@trpc/server";
import { type } from "arktype";
import { retryReviewReconciliation, reviewReconciliation } from "../reviewReconciliation";
import { symbolRequest, symbolSource } from "../symbolApi";
import { procedure } from "./init";
import { DurableReviewRef, requestAlias, ReviewRef } from "./refs";
import type { ReconciliationStatus } from "../../shared/reconciliation";
import type { SymbolIndex } from "../../shared/symbols";

/**
 * The comparison to index and its changed files. `retry` restarts a failed index.
 *
 * Only the shape is checked here; `symbolRequest` validates revisions and paths with its own messages.
 */
const SymbolQuery = type({
  head: "string",
  "base?": "string",
  "single?": "boolean",
  "retry?": "boolean",
  files: type({ path: "string", oldPath: "string" }).array().atMostLength(5000),
});

/** Procedures that prepare a review's files, for PRs and local reviews alike. */
export const reviewFileProcedures = {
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
      const query = symbolRequest(input);
      if (!("repo" in review)) {
        const workspace = review.workspace;
        return symbols.read(
          symbolSource(alias, query, (file) =>
            options.ctx.services.workspaces.contents(workspace, query.head, file.path, query.base),
          ),
          query.retry,
        );
      }
      const base = query.base;
      if (!base || !/^[a-f0-9]{40}$/.test(query.head) || !/^[a-f0-9]{40}$/.test(base))
        throw new Error("Invalid PR symbol comparison");
      const github = options.ctx.services.github;
      return symbols.read(
        symbolSource(alias, query, (file) =>
          github.contents(
            review.repo,
            String(review.number),
            query.head,
            base,
            file.path,
            file.oldPath,
            query.single,
          ),
        ),
        query.retry,
      );
    }),
};
