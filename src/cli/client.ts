import { createTRPCClient, httpLink, TRPCClientError } from "@trpc/client";
import type { AppRouter } from "../server/trpc/router";

/** The `/api/health` version this checkout's CLI and plugin expect, from `src/server/daemon/api.ts`. */
export const apiVersion = 2;

/**
 * A typed client for a Biff daemon's tRPC procedures, used by the CLI and the OpenCode plugin.
 *
 * I.e. `biffClient("http://127.0.0.1:4567").agentSessions.get.query({ id })`.
 */
export function biffClient(origin: string) {
  return createTRPCClient<AppRouter>({ links: [httpLink({ url: `${origin}/api/trpc` })] });
}

/** Whether a call failed because nothing is listening, such as before the first `biff` starts a daemon. */
export function isUnreachable(error: unknown): boolean {
  return (
    error instanceof TypeError ||
    (error instanceof TRPCClientError && error.cause instanceof TypeError)
  );
}
