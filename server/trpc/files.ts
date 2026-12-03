import { type } from "arktype";
import { TRPCError } from "@trpc/server";
import { retryReviewReconciliation, reviewReconciliation } from "../reviewReconciliation";
import { symbolRequest, symbolSource } from "../symbolApi";
import type { SymbolIndexes } from "../symbolIndexes";
import { procedure, type ApiContext } from "./init";
import { DurableReviewRef, PullRequestRef, requireStorage, reviewScope, ReviewRef } from "./refs";
import type { FileDiffLoadedFiles } from "@pierre/diffs";
import type { ReconciliationStatus } from "../../shared/reconciliation";
import type { SymbolIndex } from "../../shared/symbols";
import type { ViewedFiles } from "../../shared/types";

/** A repository-relative path or revision the browser names; `symbolRequest` and the services check their exact forms. */
const Text = type("string.nonblank").and("string <= 65000");

/**
 * The comparison to index and its changed files. `retry` restarts a failed index.
 *
 * Only the shape is checked here; `symbolRequest` validates revisions and paths with its own messages.
 */
const SymbolQuery = type({ head: "string", "base?": "string", "single?": "boolean", "retry?": "boolean", files: type({ path: "string", oldPath: "string" }).array().atMostLength(5000) });

/** Procedures that prepare a review's files, for PRs and local reviews alike. */
export const reviewFileProcedures = {
  /** Progress of the shared job that classifies files and moves saved state to this comparison. */
  reconciliation: procedure.input(DurableReviewRef).query(async (options): Promise<ReconciliationStatus> => {
    const status = reviewReconciliation(requireStorage(options.ctx), await reviewScope(options.ctx, options.input));
    if (!status) throw new TRPCError({ code: "NOT_FOUND", message: "Reopen the review to start reconciliation" });
    return status;
  }),

  /** Retry a failed reconciliation of the same comparison. */
  retryReconciliation: procedure.input(DurableReviewRef).mutation(async (options): Promise<ReconciliationStatus> => {
    const status = retryReviewReconciliation(requireStorage(options.ctx), await reviewScope(options.ctx, options.input));
    if (!status) throw new TRPCError({ code: "NOT_FOUND", message: "Reopen the review to start reconciliation" });
    return status;
  }),

  /**
   * Start or poll the symbol index for a comparison; the browser polls until it is complete.
   *
   * The server reads source itself, from the working copy or GitHub, so browsers never send file text.
   */
  symbols: procedure.input(ReviewRef.and(SymbolQuery)).mutation(async (options): Promise<SymbolIndex> => {
    const input = options.input;
    const symbols = requireSymbols(options.ctx);
    const scope = await reviewScope(options.ctx, input);
    const query = symbolRequest(input);
    if (!("repo" in input)) {
      const workspace = input.workspace;
      return symbols.read(symbolSource(scope, query, (file) => options.ctx.services.workspaces.contents(workspace, query.head, file.path, query.base)), query.retry);
    }
    const base = query.base;
    if (!base || !/^[a-f0-9]{40}$/.test(query.head) || !/^[a-f0-9]{40}$/.test(base)) throw new Error("Invalid PR symbol comparison");
    const github = options.ctx.services.github;
    return symbols.read(symbolSource(scope, query, (file) => github.contents(input.repo, String(input.number), query.head, base, file.path, file.oldPath, query.single)), query.retry);
  }),
};

/** Procedures for one GitHub PR's files and Viewed flags. */
export const prFileProcedures = {
  /** Both versions of one file in the comparison. `single` compares one commit with its parent. */
  contents: procedure.input(PullRequestRef.and({ head: Text, base: Text, path: Text, oldPath: Text, "single?": "boolean" })).mutation((options): Promise<FileDiffLoadedFiles> => {
    const input = options.input;
    return options.ctx.services.github.contents(input.repo, String(input.number), input.head, input.base, input.path, input.oldPath, input.single === true);
  }),

  /** GitHub's Viewed flags, with the background sync's progress and failures when it is running. */
  viewed: procedure.input(PullRequestRef).query(async (options): Promise<ViewedFiles> => {
    const input = options.input;
    return options.ctx.services.githubViewedSync?.status(`${input.repo.toLowerCase()}/${input.number}`) ?? await options.ctx.services.github.viewedFiles(input.repo, String(input.number));
  }),

  /** Retry syncing Viewed flags to GitHub, then answer the sync's status. */
  retryViewedSync: procedure.input(PullRequestRef).mutation(async (options): Promise<ViewedFiles | undefined> => {
    const sync = options.ctx.services.githubViewedSync;
    if (!sync) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "GitHub Viewed sync is unavailable" });
    const scope = `${options.input.repo.toLowerCase()}/${options.input.number}`;
    await sync.retry(scope);
    return sync.status(scope);
  }),
};

/** Both versions of one file at a working-copy commit, for the local diff viewer. */
export const workspaceContents = procedure.input(type({ id: "0 < string <= 200", commit: Text, path: Text, "base?": Text })).mutation((options): Promise<FileDiffLoadedFiles> => {
  const input = options.input;
  return options.ctx.services.workspaces.contents(input.id, input.commit, input.path, input.base);
});

/** Symbol indexing needs review storage; procedures that index fail clearly without it. */
function requireSymbols(ctx: ApiContext): SymbolIndexes {
  if (!ctx.services.symbols) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Symbol indexing is unavailable" });
  return ctx.services.symbols;
}
