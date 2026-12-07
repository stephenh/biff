import { initTRPC, TRPCError } from "@trpc/server";
import type { Services } from "../daemon/services";
import type { ReviewId } from "../../shared/types";
import { queryReviewById } from "../reviews/reviewStore";

/** Each call sees the same services as the hand-written routes. */
export interface ApiContext {
  services: Services;
}

/** What a procedure sees: the services, plus the reviews it looked up, which `reviewMerges` checks afterward. */
export interface ProcedureContext extends ApiContext {
  resolvedReviews: Set<ReviewId>;
}

/**
 * Shared tRPC builder for every procedure.
 *
 * Clients show `error.message` to readers, so input validation reports one ArkType line per
 * problem instead of tRPC's JSON dump of Standard Schema issues.
 */
const t = initTRPC.context<ApiContext>().create({
  // Live subscriptions use SSE. Pings keep a quiet stream inside the server's 120s idle timeout,
  // and a browser that hears nothing for 30s reconnects and receives the current state again.
  sse: {
    ping: { enabled: true, intervalMs: 15_000 },
    client: { reconnectAfterInactivityMs: 30_000 },
  },
  errorFormatter(options) {
    const issues = standardIssues(options.error.cause);
    return issues ? { ...options.shape, message: issues } : options.shape;
  },
});

/**
 * Domain code rejects requests by throwing plain Errors, such as "Invalid active time range".
 *
 * tRPC would report those as 500s. Report them as 400s with their message instead, as the
 * hand-written routes always did, so a status code never depends on which router served it.
 */
const domainErrors = t.middleware(async (options) => {
  const result = await options.next();
  if (
    !result.ok &&
    result.error.code === "INTERNAL_SERVER_ERROR" &&
    result.error.cause instanceof Error
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: result.error.message,
      cause: result.error.cause,
    });
  }
  return result;
});

/**
 * Report a review merged mid-request as a conflict to reload, not as a missing row or an empty read.
 *
 * Procedures look up a review's ID once (`findOrCreateReviewId`, `findReviewId`). Linking a PR to a local bookmark
 * merges the PR's review into the bookmark's and deletes the PR's row. If that happens between the lookup and
 * the read or write, a write fails on its foreign key and a read finds nothing. Either way, a retry looks the ID
 * up again and finds the surviving review.
 */
const reviewMerges = t.middleware(async (options) => {
  const resolvedReviews = new Set<ReviewId>();
  const result = await options.next({ ctx: { resolvedReviews } });
  const db = options.ctx.services.storage.db;
  if ([...resolvedReviews].some((id) => !queryReviewById(db, id))) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "This review was merged into another one. Reload to continue.",
    });
  }
  return result;
});

/**
 * The request's abort signal, which also aborts when the daemon stops.
 *
 * Live streams and long polls listen to it, so a stopping daemon ends their responses cleanly
 * instead of dropping the connections when the process exits.
 */
export function stopSignal(options: { signal: AbortSignal | undefined; ctx: ApiContext }) {
  const stopping = options.ctx.services.stopping.signal;
  return options.signal ? AbortSignal.any([options.signal, stopping]) : stopping;
}

export const router = t.router;
export const procedure = t.procedure.use(domainErrors).use(reviewMerges);
export const createCallerFactory = t.createCallerFactory;

/** Join Standard Schema issue messages, which ArkType already writes as whole lines naming their path, or return undefined for other errors. */
function standardIssues(cause: unknown): string | undefined {
  if (!cause || typeof cause !== "object" || !("issues" in cause) || !Array.isArray(cause.issues))
    return;
  return cause.issues.map((issue: { message?: unknown }) => String(issue.message)).join("\n");
}
