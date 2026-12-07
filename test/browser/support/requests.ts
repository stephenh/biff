import type { APIResponse, Page, Request, Route } from "@playwright/test";
import type { inferRouterInputs } from "@trpc/server";
import type { AppRouter } from "../../../src/server/trpc/router";

type Inputs = inferRouterInputs<AppRouter>;

/** A procedure's dotted path, such as `review.saveApprovals`. */
export type ProcedurePath = {
  [Area in keyof Inputs & string]: `${Area}.${keyof Inputs[Area] & string}`;
}[keyof Inputs & string];

/** The input a procedure takes, such as `{ review, head, changes }` for `review.saveApprovals`. */
export type ProcedureInput<Path extends ProcedurePath> =
  Path extends `${infer Area extends keyof Inputs}.${infer Name}`
    ? Name extends keyof Inputs[Area]
      ? Inputs[Area][Name]
      : never
    : never;

/** Held requests to one procedure. The test sends them on with `release`, or fails them with `fail`. */
export interface HeldRequests {
  /**
   * Resolves once `count` requests have been held in total.
   *
   * Pressing a key or clicking returns before the browser's request reaches the hold. A test that
   * releases right after the action can miss it, and that request then goes to the server on its
   * own, racing the released ones. Wait for it first when the order matters.
   */
  waitForHeld(count: number): Promise<void>;
  /** Send the held requests to the real server, one at a time in the order the browser made them. */
  release(): Promise<void>;
  /** Answer the held requests with an error, as if the server had failed them. */
  fail(message: string): Promise<void>;
}

/**
 * Hold the browser's requests to one procedure until the test releases or fails them.
 *
 * `when` picks which requests to hold, such as saves for one file; others go straight to the server.
 * `release` sends the held requests to the real server one at a time. Each waits for the one before
 * it to answer, so the server sees them in the order the browser sent them. After `release` or
 * `fail`, later requests pass through.
 */
export async function holdRequests<Path extends ProcedurePath>(
  page: Page,
  path: Path,
  when: (input: ProcedureInput<Path>) => boolean = () => true,
): Promise<HeldRequests> {
  const held: Route[] = [];
  // `arrived` counts every request ever held; `held` empties on release.
  let arrived = 0;
  const waiters: { count: number; resolve(): void }[] = [];
  let holding = true;
  await page.route(procedureUrl(path), async (route) => {
    if (!holding || !when(inputOf(route.request()) as ProcedureInput<Path>))
      return route.fallback();
    held.push(route);
    arrived++;
    for (const waiter of waiters) if (waiter.count <= arrived) waiter.resolve();
  });
  return {
    waitForHeld(count) {
      if (count <= arrived) return Promise.resolve();
      const waiter = Promise.withResolvers<void>();
      waiters.push({ count, resolve: waiter.resolve });
      return waiter.promise;
    },
    async release() {
      holding = false;
      for (const route of held.splice(0)) await route.fulfill({ response: await route.fetch() });
    },
    async fail(message) {
      holding = false;
      for (const route of held.splice(0)) await fulfillError(route, path, message);
    },
  };
}

/** One procedure's answers. The server has already given them, and the test holds them back. */
export interface HeldResponses {
  /** Resolves once the server has answered the first held request. */
  answered: Promise<void>;
  /** Pass the server's answers to the browser. */
  release(): Promise<void>;
  /** Answer the browser with an error instead, as if the connection dropped after the server saved. */
  lose(message: string): Promise<void>;
}

/**
 * Send the browser's requests to one procedure to the server, but hold its answers until released.
 *
 * Use it for "the server saved, but the browser hasn't heard yet". I.e. GitHub accepts a
 * publication while the reader navigates elsewhere, or a response is lost on the way back. `when`
 * picks which requests to hold. After `release` or `lose`, later answers pass straight through.
 */
export async function holdResponses<Path extends ProcedurePath>(
  page: Page,
  path: Path,
  when: (input: ProcedureInput<Path>) => boolean = () => true,
): Promise<HeldResponses> {
  const held: { route: Route; response: APIResponse }[] = [];
  const answered = Promise.withResolvers<void>();
  let holding = true;
  await page.route(procedureUrl(path), async (route) => {
    if (!holding || !when(inputOf(route.request()) as ProcedureInput<Path>))
      return route.fallback();
    const response = await route.fetch();
    // A test can release before the server answers; that answer then goes straight to the browser.
    if (!holding) return route.fulfill({ response });
    held.push({ route, response });
    answered.resolve();
  });
  return {
    answered: answered.promise,
    async release() {
      holding = false;
      for (const entry of held.splice(0)) await entry.route.fulfill({ response: entry.response });
    },
    async lose(message) {
      holding = false;
      for (const entry of held.splice(0)) await fulfillError(entry.route, path, message);
    },
  };
}

/**
 * Fail the browser's requests to one procedure with `message`, until `stop` is called.
 *
 * Use it for "the server is unavailable": the request never reaches the server, as when it is down.
 * `when` picks which requests fail; others go to the server.
 */
export async function failRequests<Path extends ProcedurePath>(
  page: Page,
  path: Path,
  message: string,
  when: (input: ProcedureInput<Path>) => boolean = () => true,
): Promise<{ stop(): Promise<void> }> {
  const url = procedureUrl(path);
  async function handler(route: Route): Promise<void> {
    if (!when(inputOf(route.request()) as ProcedureInput<Path>)) return route.fallback();
    await fulfillError(route, path, message);
  }
  await page.route(url, handler);
  return { stop: () => page.unroute(url, handler) };
}

/**
 * Record the input of every request the browser sends to one procedure from now on.
 *
 * The returned list grows as requests go out, so a test can poll it. I.e. a failed save and its
 * Retry leave two inputs. A test compares them to check the browser resent the same submission.
 */
export function recordRequests<Path extends ProcedurePath>(
  page: Page,
  path: Path,
): ProcedureInput<Path>[] {
  const inputs: ProcedureInput<Path>[] = [];
  const matches = procedureUrl(path);
  page.on("request", (request) => {
    if (matches(new URL(request.url()))) inputs.push(inputOf(request) as ProcedureInput<Path>);
  });
  return inputs;
}

/** Matches exactly one procedure's URL, such as `/api/trpc/review.saveApprovals?input=…`. */
function procedureUrl(path: ProcedurePath): (url: URL) => boolean {
  return (url) => url.pathname === `/api/trpc/${path}`;
}

/** A tRPC request's input: the `input` query parameter of a query, or the body of a mutation. */
function inputOf(request: Request): unknown {
  const raw =
    request.method() === "GET"
      ? new URL(request.url()).searchParams.get("input")
      : request.postData();
  return raw ? JSON.parse(raw) : undefined;
}

/** Answer with tRPC's error envelope, so the browser raises a `TRPCClientError` with `message`. */
function fulfillError(route: Route, path: string, message: string): Promise<void> {
  return route.fulfill({
    status: 400,
    json: {
      error: { message, code: -32600, data: { code: "BAD_REQUEST", httpStatus: 400, path } },
    },
  });
}
