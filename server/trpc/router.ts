import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { completeServices, type ServiceOptions, type Services } from "../api";
import { createCallerFactory, router } from "./init";
import { inboxRouter } from "./inbox";
import { prRouter } from "./pr";
import { reviewRouter } from "./review";
import { workspacesRouter } from "./workspaces";

/**
 * Every typed procedure. Endpoints move here from the hand-written routes in server/api.ts one group at a time.
 *
 * The browser imports only `AppRouter` as a type, so server code never reaches the bundle.
 */
export const appRouter = router({
  inbox: inboxRouter,
  pr: prRouter,
  review: reviewRouter,
  workspaces: workspacesRouter,
});

export type AppRouter = typeof appRouter;

const callerFactory = createCallerFactory(appRouter);

/** Call procedures directly in tests, with validation but without HTTP. Omitted services get createApi's defaults. */
export function createCaller(context: { services: ServiceOptions }) {
  return callerFactory({ services: completeServices(context.services) });
}

/** Serve `/api/trpc/*` after createApi has already rejected cross-site and non-local requests. */
export function handleTrpc(request: Request, services: Services): Promise<Response> {
  return fetchRequestHandler({
    endpoint: "/api/trpc",
    req: request,
    router: appRouter,
    createContext: () => ({ services }),
    // Match the hand-written routes: API responses describe live state and must never be cached.
    responseMeta: () => ({ headers: new Headers({ "Cache-Control": "no-store" }) }),
  });
}
