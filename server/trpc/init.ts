import { initTRPC } from "@trpc/server";
import type { Services } from "../api";

/** Each call sees the same services as the hand-written routes. */
export interface ApiContext { services: Services }

/**
 * Shared tRPC builder for every procedure.
 *
 * Clients show `error.message` to readers, so input validation reports one ArkType line per
 * problem instead of tRPC's JSON dump of Standard Schema issues.
 */
const t = initTRPC.context<ApiContext>().create({
  errorFormatter(options) {
    const issues = standardIssues(options.error.cause);
    return issues ? { ...options.shape, message: issues } : options.shape;
  },
});

export const router = t.router;
export const procedure = t.procedure;
export const createCallerFactory = t.createCallerFactory;

/** Join Standard Schema issue messages, which ArkType already writes as whole lines naming their path, or return undefined for other errors. */
function standardIssues(cause: unknown): string | undefined {
  if (!cause || typeof cause !== "object" || !("issues" in cause) || !Array.isArray(cause.issues)) return;
  return cause.issues.map((issue: { message?: unknown }) => String(issue.message)).join("\n");
}
