import type { BrowserContext, Page, Route } from "@playwright/test";
import type { AnyProcedure, inferProcedureInput, inferProcedureOutput } from "@trpc/server";
import type { AppRouter } from "../../server/trpc/router";
import type { CachedRead } from "../../shared/types";
import type { FollowUp } from "../../shared/followUps";
import { matchesChange, type ReviewedChange } from "../../shared/progress";

/** Each procedure in the router, keyed by its dotted path such as `pr.stack`. */
type Procedures = { [Entry in ProcedureEntries<AppRouter["_def"]["record"]> as Entry[0]]: Entry[1] };

/** A fake answer for each procedure, typed by the real router so a changed API fails `tsc` here. */
export type ApiHandlers = {
  [Path in keyof Procedures]: (input: inferProcedureInput<Procedures[Path]>) => inferProcedureOutput<Procedures[Path]> | Promise<inferProcedureOutput<Procedures[Path]>>;
};

/**
 * Neutral answers for every procedure, so a spec only describes what it is about.
 *
 * The returned object is deliberately not Partial: adding a procedure to the router fails `tsc`
 * until it has a default here, instead of failing specs at runtime. TypeScript checks each
 * answer's required fields and their types, but not extra fields, because a handler may return
 * a value or a promise.
 *
 * Approvals and follow-ups keep state, like a fresh server, so saving then reloading shows the save.
 */
export function defaultApi(): ApiHandlers {
  let approvals: ReviewedChange[] = [];
  let followUps: FollowUp[] = [];
  let reads: string[] = [];
  let commentIds = 1000;
  return {
    "pr.stack": () => null,
    "pr.failedChecks": () => [],
    "pr.mentions": () => [],
    "pr.status": () => cachedRead({ reviewDecision: "REVIEW_REQUIRED", checks: "Passing" }),
    "pr.metadata": (input) => cachedRead({ number: input.number, title: "Fixture PR", body: "", html_url: `https://github.com/${input.repo}/pull/${input.number}`, state: "open", draft: false,
      user: { login: "author" }, head: { sha: "a".repeat(40), ref: "feature" }, base: { sha: "b".repeat(40), ref: "main" } }),
    "pr.conversation": () => cachedRead({ viewer: "me", comments: [], inline: [], reviews: [] }),
    "pr.sinceReview": () => ({ head: null, base: null, hunks: [] }),
    "review.activeTime": () => ({ totalMs: 0, lastActiveAt: null, byHead: [] }),
    "review.recordActiveTime": () => ({ totalMs: 0, lastActiveAt: null, byHead: [] }),
    "review.seenHunks": (input) => ({ head: input.head, base: input.base, hunks: [] }),
    "review.seeHunk": () => ({ seenAt: new Date().toISOString() }),
    "review.historicalHunks": () => ({ observations: [], missing: 0 }),
    "review.commentReads": () => reads,
    "review.saveCommentReads": (input) => {
      reads = [...new Set([...reads, ...input.keys])];
      return reads;
    },
    "pr.resolveComment": (input) => ({ resolved: input.resolved, version: 1 }),
    "pr.resolveThread": () => ({ viewer: "me", comments: [], inline: [], reviews: [], version: 1, commentReads: reads }),
    "pr.postComment": (input) => ({ id: commentIds++, body: input.body, user: { login: "me" }, html_url: "", ...(input.replyTo ? { in_reply_to_id: input.replyTo } : {}) }),
    "pr.postInlineComment": (input) => ({ ...input.comment, id: commentIds++, user: { login: "me" }, html_url: "" }),
    "pr.changeComment": () => ({ saved: true }),
    "pr.reanchorThread": (input) => ({ path: input.path, line: input.line, side: input.side, commitId: input.commitId, baseCommitId: input.baseCommitId, matched: true }),
    "review.approvals": () => approvals,
    "review.saveApprovals": (input) => {
      for (const change of input.changes) {
        approvals = approvals.filter((record) => !matchesChange(record, change.identity));
        if (change.reviewed) approvals.push({ ...change.identity, head: input.head, reviewedAt: new Date().toISOString() });
      }
      return approvals;
    },
    "review.followUps": () => followUps,
    // The server also approves a hunk when it is flagged, but this fake keeps flags and approvals apart.
    "review.setFollowUp": (input) => {
      const target = input.target;
      followUps = followUps.filter((item) => target.type === "hunk" ? item.type !== "hunk" || !matchesChange(item, target.identity) : item.type !== "thread" || item.id !== target.id);
      if (input.enabled && target.type === "hunk") followUps.push({ ...target.identity, type: "hunk", head: target.head, source: "repo" in input ? "pr" : "local" });
      if (input.enabled && target.type === "thread") followUps.push({ type: "thread", id: target.id, label: target.id, location: { path: "", line: 1, side: "RIGHT" } });
      return followUps;
    },
    // Like the server: a PR's lifetime names its PR; a local one has no link until one is discovered.
    "review.identity": (input) => ({ id: "f".repeat(64), closed: false, ...("repo" in input ? { pr: `${input.repo.toLowerCase()}/${input.number}` } : {}) }),
  };
}

/** A saved PR projection that is fresh and not refreshing, as the server answers once GitHub has been read. */
export function cachedRead<T>(data: T): CachedRead<T> {
  return { data, sync: { updatedAt: Date.now(), refreshing: false } };
}

/**
 * Answer the browser's tRPC calls from typed handlers, falling back to `defaultApi`.
 *
 * Register it after a spec's own `**\/api/**` stub: Playwright tries the newest route first,
 * so tRPC calls land here and other URLs keep the spec's answers. Reassign entries on the
 * returned object to change an answer during a test.
 */
export async function mockApi(target: Page | BrowserContext, overrides: Partial<ApiHandlers> = {}): Promise<ApiHandlers> {
  const handlers: ApiHandlers = { ...defaultApi(), ...overrides };
  await target.route("**/api/trpc/**", (route) => answer(route, handlers));
  return handlers;
}

/** Hold a procedure's answer until `until` settles, then answer as before; for testing pending saves. */
export function holdUntil<Path extends keyof ApiHandlers>(api: ApiHandlers, path: Path, until: Promise<unknown>): void {
  const answer = api[path] as (input: unknown) => unknown;
  api[path] = (async (input: unknown) => { await until; return answer(input); }) as ApiHandlers[Path];
}

/** Make a procedure fail with `message`, which the browser shows as the error. */
export function rejectWith(api: ApiHandlers, path: keyof ApiHandlers, message: string): void {
  api[path] = (() => { throw new Error(message); }) as never;
}

/**
 * Speak tRPC's non-batched HTTP protocol, which `httpLink` in src/trpc.ts uses.
 *
 * I.e. `GET /api/trpc/pr.stack?input={"repo":"a/b","number":1}` answers `{ "result": { "data": … } }`,
 * and a thrown error answers `{ "error": { "message": … } }`, which the client raises with that message.
 */
async function answer(route: Route, handlers: ApiHandlers): Promise<void> {
  const request = route.request();
  const url = new URL(request.url());
  const path = decodeURIComponent(url.pathname.slice("/api/trpc/".length));
  const handler = handlers[path as keyof ApiHandlers] as ((input: unknown) => unknown) | undefined;
  if (!handler) return route.fulfill({ status: 404, json: failure(`No mock for ${path}`, "NOT_FOUND", 404, path) });

  const raw = request.method() === "GET" ? url.searchParams.get("input") : request.postData();
  try {
    const data = await handler(raw ? JSON.parse(raw) : undefined);
    await route.fulfill({ json: { result: { data } } });
  } catch (cause) {
    await route.fulfill({ status: 400, json: failure(cause instanceof Error ? cause.message : String(cause), "BAD_REQUEST", 400, path) });
  }
}

/** The error envelope tRPC's server sends, so the client raises it as a TRPCClientError with this message. */
function failure(message: string, code: string, httpStatus: number, path: string) {
  return { error: { message, code: -32600, data: { code, httpStatus, path } } };
}

/** Flatten nested router records into `[path, procedure]` pairs, such as `["pr.stack", …]`. */
type ProcedureEntries<Record, Prefix extends string = ""> = {
  [Key in keyof Record & string]: Record[Key] extends AnyProcedure ? [`${Prefix}${Key}`, Record[Key]] : ProcedureEntries<Record[Key], `${Prefix}${Key}.`>;
}[keyof Record & string];
