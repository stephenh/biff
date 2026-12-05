import { createTRPCClient, httpLink } from "@trpc/client";
import type { createApi } from "../../src/server/daemon/api";
import type { AppRouter } from "../../src/server/trpc/router";

/**
 * A typed tRPC client that sends real HTTP requests into a test's `createApi` handler.
 *
 * Use it where a test covers the HTTP contract: routing, host and origin checks, validation
 * messages, and retries. Tests of domain behavior can call `createCaller` instead.
 */
export function apiClient(api: ReturnType<typeof createApi>, origin = "http://127.0.0.1:4567") {
  return createTRPCClient<AppRouter>({
    links: [
      httpLink({
        url: `${origin}/api/trpc`,
        fetch: (url, init) => api(new Request(url, init as RequestInit)),
      }),
    ],
  });
}
