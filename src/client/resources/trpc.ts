import { createTRPCClient, httpLink, httpSubscriptionLink, splitLink } from "@trpc/client";
import type { AppRouter } from "../../server/trpc/router";

/**
 * Typed client for the server's tRPC procedures.
 *
 * `httpLink` sends one request per call rather than batching them, so each call keeps its own
 * abort signal and failure, and tests can stub one procedure at a time. Subscriptions use
 * server-sent events, which reconnect on their own.
 */
export const trpc = createTRPCClient<AppRouter>({
  links: [
    splitLink({
      condition: (operation) => operation.type === "subscription",
      true: httpSubscriptionLink({ url: "/api/trpc" }),
      false: httpLink({ url: "/api/trpc" }),
    }),
  ],
});

/** The same client for small writes that must finish after the page hides or unloads, such as active-time segments. */
export const trpcKeepalive = createTRPCClient<AppRouter>({
  links: [
    httpLink({
      url: "/api/trpc",
      fetch: (url, init) => fetch(url, { ...(init as RequestInit), keepalive: true }),
    }),
  ],
});
