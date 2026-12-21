import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import type { Services } from "../daemon/services";
import { agentSessionsRouter } from "../agentSessions/agentSessionsRouter";
import { createCallerFactory, router } from "./init";
import { inboxRouter } from "../inbox/inboxRouter";
import { insightsRouter } from "../insights/insightsRouter";
import { prRouter } from "../pullRequests/prRouter";
import { reviewRouter } from "../reviews/reviewRouter";
import { workingCopiesRouter } from "../workingCopies/workingCopiesRouter";

/**
 * Every typed procedure, for the browser, the `biff` CLI, and the OpenCode plugin.
 *
 * The browser imports only `AppRouter` as a type, so server code never reaches the bundle.
 */
const appRouter = router({
  agentSessions: agentSessionsRouter,
  inbox: inboxRouter,
  insights: insightsRouter,
  pr: prRouter,
  review: reviewRouter,
  workingCopies: workingCopiesRouter,
});

export type AppRouter = typeof appRouter;

const callerFactory = createCallerFactory(appRouter);

/** Call procedures directly in tests, with validation but without HTTP. */
export function createCaller(services: Services) {
  return callerFactory({ services });
}

/** Serve `/api/trpc/*` after createApi has already rejected cross-site and non-local requests. */
export function handleTrpc(request: Request, services: Services): Promise<Response> {
  return fetchRequestHandler({
    endpoint: "/api/trpc",
    req: request,
    router: appRouter,
    createContext: () => ({ services }),
    // API responses describe live state, so no browser or proxy may cache them, as in `api.ts`.
    responseMeta: () => ({ headers: new Headers({ "Cache-Control": "no-store" }) }),
  });
}
