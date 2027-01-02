import { TRPCError } from "@trpc/server";
import { type } from "arktype";
import { retryReviewReconciliation, reviewReconciliation } from "./reconciliationJobs";
import type { Comparison as DiffSides } from "../github/githubClient";
import type { SymbolSource } from "../symbols/symbolIndexes";
import { testOutline } from "../symbols/testOutline";
import { procedure, type ApiContext } from "../trpc/init";
import { DurableReviewRef, requestAlias, ReviewRef } from "../trpc/refs";
import type { ReconciliationStatus } from "../../shared/reviews/reconciliation";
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
 * The immutable comparison to read for symbol and test search.
 *
 * Revisions are commit SHAs, or a Git working-tree capture, never a branch name that could move.
 * Browsers name files only; the server reads their source itself.
 */
const Comparison = type({
  review: ReviewRef,
  head: type(/^(?:[a-f0-9]{40,64}|worktree:[^\s]{1,200})$/).describe(
    "a commit SHA or worktree capture",
  ),
  "base?": type(/^[a-f0-9]{40,64}$/).describe("a commit SHA"),
  "single?": "boolean",
});
const SourceFile = type({ "+": "delete", path: SourcePath, oldPath: SourcePath });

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

  /** Scan only the requested file and side, independently of the review-wide index. */
  tests: procedure
    .input(Comparison.and({ file: SourceFile, side: "'LEFT' | 'RIGHT'" }))
    .query(async (options) => {
      const { file, side } = options.input;
      const source = await symbolSource(options.ctx, options.input, [file]);
      const contents = await source.load(file);
      const base = side === "LEFT";
      const text = base ? contents.oldFile : contents.newFile;
      return testOutline(base ? file.oldPath : file.path, text?.contents ?? "");
    }),

  /**
   * Start or poll the symbol index for a comparison; the browser polls until it is complete.
   *
   * The server reads source itself, from the working copy or GitHub, so browsers never send file text.
   */
  symbols: procedure
    .input(Comparison.and({ "retry?": "boolean", files: SourceFile.array().atMostLength(5000) }))
    .mutation(async (options): Promise<SymbolIndex> => {
      const input = options.input;
      const source = await symbolSource(options.ctx, input, input.files);
      return options.ctx.services.symbols.read(source, input.retry);
    }),
};

/**
 * Read files from the same comparison for both pickers.
 *
 * Its revision names the exact head, base, and single-commit choice.
 */
async function symbolSource(
  ctx: ApiContext,
  input: typeof Comparison.infer,
  files: SymbolSource["files"],
): Promise<SymbolSource> {
  const { review, head, base } = input;
  const single = input.single === true;
  const alias = await requestAlias(ctx, review);
  const revision = JSON.stringify([head, base ?? null, single]);
  const source = { alias, revision, files };
  if (!("repo" in review)) {
    return {
      ...source,
      load: (file) =>
        ctx.services.workingCopies.contents(review.workingCopy, head, file.path, base),
    };
  }
  if (!base || !/^[a-f0-9]{40}$/.test(head) || !/^[a-f0-9]{40}$/.test(base))
    throw new Error("Invalid PR symbol comparison");
  const github = ctx.services.github;
  const { repo } = review;
  const target: string = base;
  let request: Promise<DiffSides> | undefined;
  return {
    ...source,
    load: async (file) => {
      const { before } = await readComparison();
      return github.contents(repo, head, before, file.path, file.oldPath);
    },
    fileRevision: async (file) => {
      const comparison = await readComparison();
      const blob = comparison.blobs[file.path];
      // The old side is `oldPath` at `before`, and the new side is the blob, so a push that
      // changes neither keeps this revision. I.e. `["blob", "3b4b06e…", "modified:b404e9a…"]`.
      return blob && JSON.stringify(["blob", comparison.before, blob]);
    },
  };

  /** Every file needs the same answer, so ask GitHub once, when the first file loads. */
  function readComparison(): Promise<DiffSides> {
    return (request ??= github.comparison(repo, head, target, single));
  }
}
