import type { BrowserContext, Page, Route } from "@playwright/test";
import type { AnyProcedure, inferProcedureInput, inferProcedureOutput } from "@trpc/server";
import type { AppRouter } from "../../../server/trpc/router";
import type { Discussion, ReviewThread } from "../../../shared/discussion";
import type { InboxList } from "../../../shared/inbox";
import type {
  CachedRead,
  GitHubReview,
  LocalReview,
  PullRequest,
  ReviewDraft,
  Revision,
  WorkingCopy,
} from "../../../shared/types";
import type { FollowUp } from "../../../shared/followUps";
import { matchesChange, type ReviewedChange } from "../../../shared/progress";

/** Each procedure in the router, keyed by its dotted path such as `pr.stack`. */
type Procedures = {
  [Entry in ProcedureEntries<AppRouter["_def"]["record"]> as Entry[0]]: Entry[1];
};

/**
 * A fake answer for each procedure, typed by the real router so a changed API fails `tsc` here.
 *
 * A subscription answers with the events to send when the browser connects, such as `[discussion]`.
 */
export type ApiHandlers = {
  [Path in keyof Procedures]: (
    input: inferProcedureInput<Procedures[Path]>,
  ) =>
    | Answer<inferProcedureOutput<Procedures[Path]>>
    | Promise<Answer<inferProcedureOutput<Procedures[Path]>>>;
};

/** A query or mutation's result, or a subscription's list of events. */
type Answer<Output> = Output extends AsyncIterable<infer Event> ? Event[] : Output;

/** What the fake server remembers between calls, like the rows a real server would save. */
export interface FakeState {
  approvals: ReviewedChange[];
  followUps: FollowUp[];
  /** Message read receipts, such as `local:<message id>`. */
  reads: string[];
  discussion: Discussion;
  draft: ReviewDraft;
  workingCopies: WorkingCopy[];
}

/** A fresh server's state: nothing approved, flagged, read, discussed, or drafted. */
export function fakeState(): FakeState {
  return {
    approvals: [],
    followUps: [],
    reads: [],
    discussion: { identity: { id: "f".repeat(64), closed: false }, version: 0, threads: [] },
    draft: { commitId: "a".repeat(40), body: "", comments: [], version: 0 },
    workingCopies: [],
  };
}

/**
 * Neutral answers for every procedure, so a spec only describes what it is about.
 *
 * The returned object is deliberately not Partial: adding a procedure to the router fails `tsc`
 * until it has a default here, instead of failing specs at runtime. TypeScript checks each
 * answer's required fields and their types, but not extra fields, because a handler may return
 * a value or a promise.
 *
 * The answers that keep state read and write `state`, like a fresh server, so saving then reloading
 * shows the save. A spec that needs to seed or inspect that state passes its own `fakeState()`.
 */
export function defaultApi(state: FakeState = fakeState()): ApiHandlers {
  let commentIds = 1000;

  /** Apply a change to one local thread and return the new discussion, as the server does. */
  function changeThread(threadId: string, change: (thread: ReviewThread) => void): Discussion {
    const thread = state.discussion.threads.find((entry) => entry.id === threadId);
    if (!thread) throw new Error("Comment thread not found");
    change(thread);
    state.discussion = { ...state.discussion, version: state.discussion.version + 1 };
    return savedDiscussion();
  }

  /** The discussion as the server answers with it, which carries the review's read receipts. */
  function savedDiscussion(): Discussion {
    return { ...state.discussion, commentReads: state.reads };
  }

  /** Whether a message with this submission ID was already saved. */
  function hasMessage(submissionId: string): boolean {
    return state.discussion.threads.some((thread) =>
      thread.messages.some((message) => message.id === submissionId),
    );
  }

  return {
    "pr.stack": () => null,
    "pr.failedChecks": () => [],
    "pr.mentions": () => [],
    "pr.status": () => cachedRead({ reviewDecision: "REVIEW_REQUIRED", checks: "Passing" }),
    "pr.metadata": (input) =>
      cachedRead({
        number: input.pr.number,
        title: "Fixture PR",
        body: "",
        html_url: `https://github.com/${input.pr.repo}/pull/${input.pr.number}`,
        state: "open",
        draft: false,
        user: { login: "author" },
        head: { sha: "a".repeat(40), ref: "feature" },
        base: { sha: "b".repeat(40), ref: "main" },
      }),
    "pr.conversation": () =>
      cachedRead({
        viewer: "me",
        comments: [],
        inline: [],
        reviews: [],
        commentReads: state.reads,
      }),
    "pr.sinceReview": () => ({ head: null, base: null, hunks: [] }),
    "review.activeTime": () => ({ totalMs: 0, lastActiveAt: null, byHead: [] }),
    "review.recordActiveTime": () => ({ totalMs: 0, lastActiveAt: null, byHead: [] }),
    "review.seenHunks": (input) => ({ head: input.head, base: input.base, hunks: [] }),
    "review.seeHunk": () => ({ seenAt: new Date().toISOString() }),
    "review.historicalHunks": () => ({ observations: [], missing: 0 }),
    "review.saveCommentReads": (input) => {
      state.reads = [...new Set([...state.reads, ...input.keys])];
      return state.reads;
    },
    "pr.resolveComment": (input) => ({ resolved: input.resolved, version: 1 }),
    // Like the server, resolving reads exactly the displayed messages the browser names, and their keys are required.
    "pr.resolveThread": (input) => {
      if (!Array.isArray(input.keys)) throw new Error("Invalid keys");
      if (input.resolved || input.complete)
        state.reads = [...new Set([...state.reads, ...input.keys])];
      return {
        viewer: "me",
        comments: [],
        inline: [],
        reviews: [],
        version: 1,
        commentReads: state.reads,
      };
    },
    "pr.postComment": (input) => ({
      id: commentIds++,
      body: input.body,
      user: { login: "me" },
      html_url: "",
      ...(input.replyTo ? { in_reply_to_id: input.replyTo } : {}),
    }),
    "pr.postInlineComment": (input) => ({
      ...input.comment,
      id: commentIds++,
      user: { login: "me" },
      html_url: "",
    }),
    "pr.changeComment": () => ({ saved: true }),
    "pr.reanchorThread": (input) => ({
      path: input.path,
      line: input.line,
      side: input.side,
      commitId: input.commitId,
      baseCommitId: input.baseCommitId,
      matched: true,
    }),
    "review.discussion": () => savedDiscussion(),
    // No live updates unless a spec sends some; the browser reconnects after each answer, as it would to a restarted server.
    "review.discussionUpdates": () => [],
    // Like the server, a repeated submission ID returns what its first attempt saved.
    "review.createThread": (input) => {
      if (hasMessage(input.submissionId)) return savedDiscussion();
      const thread: ReviewThread = {
        id: crypto.randomUUID(),
        resolved: false,
        humanSequence: 1,
        anchor: {
          path: input.path,
          line: input.line,
          endLine: input.endLine ?? input.line,
          side: input.side,
          commitId: input.commitId,
          baseCommitId: input.baseCommitId,
          excerpt: "",
        },
        messages: [
          {
            id: input.submissionId,
            author: "user",
            body: input.body,
            createdAt: new Date().toISOString(),
            sequence: 1,
          },
        ],
      };
      state.discussion = {
        ...state.discussion,
        version: state.discussion.version + 1,
        threads: [...state.discussion.threads, thread],
      };
      return savedDiscussion();
    },
    "review.publishThread": (input) => changeThread(input.threadId, () => {}),
    "review.replyToThread": (input) =>
      changeThread(input.threadId, (thread) => {
        if (hasMessage(input.submissionId)) return;
        thread.humanSequence = Math.max(...thread.messages.map((message) => message.sequence)) + 1;
        thread.messages.push({
          id: input.submissionId,
          author: "user",
          body: input.body,
          createdAt: new Date().toISOString(),
          sequence: thread.humanSequence,
        });
        thread.resolved = false;
      }),
    "review.changeThreadMessage": (input) =>
      changeThread(input.threadId, (thread) => {
        const message = thread.messages.find((entry) => entry.id === input.messageId)!;
        if (input.action === "edit") message.body = input.body!;
        else thread.messages = thread.messages.filter((entry) => entry !== message);
      }),
    "review.resolveLocalThread": (input) => {
      if (!Array.isArray(input.keys)) throw new Error("Invalid keys");
      return changeThread(input.threadId, (thread) => {
        thread.resolved = input.resolved;
        if (input.resolved) state.reads = [...new Set([...state.reads, ...input.keys])];
      });
    },
    "pr.reviewDraft": () => state.draft,
    // Like the server, a save older than the stored one changes nothing.
    "pr.saveReviewDraft": (input) => {
      if (input.version >= (state.draft.version ?? 0))
        state.draft = {
          commitId: input.commitId,
          body: input.body,
          comments: input.comments,
          version: input.version,
        };
      return state.draft;
    },
    // Submitting removes what was sent from the draft, so the next read starts empty.
    "pr.submitReview": (input) => {
      state.draft = {
        commitId: input.commitId,
        body: "",
        comments: [],
        version: (state.draft.version ?? 0) + 1,
      };
      return {
        id: commentIds++,
        body: input.body,
        user: { login: "me" },
        html_url: "",
      };
    },
    "inbox.list": () => emptyList(),
    "inbox.refresh": () => emptyList(),
    "inbox.savePreferences": (input) => ({ repository: input.repository }),
    "inbox.track": () => {},
    "inbox.triage": () => ({
      undo: crypto.randomUUID(),
      previous: { archived: false, restoredUntil: 0, snoozeUntil: 0 },
    }),
    "inbox.acknowledgeChanges": () => {},
    // A fresh server has no agent review sessions; collaboration specs answer for theirs.
    "agentReview.list": () => [],
    "agentReview.start": () => noSession(),
    "agentReview.get": () => noSession(),
    "agentReview.wait": () => noSession(),
    "agentReview.updates": () => [],
    "agentReview.refresh": () => noSession(),
    "agentReview.acknowledge": () => noSession(),
    "agentReview.finish": () => noSession(),
    "agentReview.reply": () => noSession(),
    "agentReview.resolve": () => noSession(),
    "workspaces.list": () => state.workingCopies,
    "workspaces.add": (input) => {
      const copy = { id: "fixture", name: "fixture", path: input.path };
      state.workingCopies = [...state.workingCopies.filter((entry) => entry.id !== copy.id), copy];
      return copy;
    },
    "workspaces.discover": () => [],
    "workspaces.remove": (input) => {
      state.workingCopies = state.workingCopies.filter((entry) => entry.id !== input.id);
    },
    // Without a review that started reconciliation, the server has no job to report.
    "review.reconciliation": () => {
      throw new Error("Reopen the review to start reconciliation");
    },
    "review.retryReconciliation": () => {
      throw new Error("Reopen the review to start reconciliation");
    },
    "review.symbols": () => ({
      symbols: [],
      completed: 0,
      total: 0,
      state: "complete",
      errors: [],
    }),
    "pr.contents": () => noSource(),
    "pr.viewed": () => ({ files: {} }),
    "pr.retryViewedSync": () => ({ files: {} }),
    "workspaces.contents": () => noSource(),
    "pr.review": (input) =>
      prReviewFixture({
        pr: {
          number: input.pr.number,
          head: { sha: "a".repeat(40) },
          base: { sha: "b".repeat(40) },
        },
        patch: "",
        commit: input.commit || "all",
      }),
    "workspaces.review": (input) =>
      localReviewFixture({
        workspace: { id: input.id, name: input.id, path: `/${input.id}` },
        selected: { commit_id: "a".repeat(40), change_id: "k".repeat(32), description: "Fixture" },
        patch: "",
      }),
    "workspaces.startReview": () => ({ id: "f".repeat(64), closed: false }),
    "review.approvals": () => state.approvals,
    "review.saveApprovals": (input) => {
      for (const change of input.changes) {
        state.approvals = state.approvals.filter(
          (record) => !matchesChange(record, change.identity),
        );
        if (change.reviewed)
          state.approvals.push({
            ...change.identity,
            head: input.head,
            reviewedAt: new Date().toISOString(),
          });
      }
      return state.approvals;
    },
    "review.followUps": () => state.followUps,
    // Flagging a hunk also approves it, as the server does in one durable operation.
    "review.setFollowUp": (input) => {
      const target = input.target;
      state.followUps = state.followUps.filter((item) =>
        target.type === "hunk"
          ? item.type !== "hunk" || !matchesChange(item, target.identity)
          : item.type !== "thread" || item.id !== target.id,
      );
      if (input.enabled && target.type === "hunk") {
        state.followUps.push({
          ...target.identity,
          type: "hunk",
          head: target.head,
          source: "repo" in input.review ? "pr" : "local",
        });
        state.approvals = [
          ...state.approvals.filter((item) => !matchesChange(item, target.identity)),
          { ...target.identity, head: target.head, reviewedAt: new Date().toISOString() },
        ];
      }
      if (input.enabled && target.type === "thread")
        state.followUps.push({
          type: "thread",
          id: target.id,
          label: target.id,
          location: { path: "", line: 1, side: "RIGHT" },
        });
      return state.followUps;
    },
    // Like the server: a PR's review names its PR; a local one has no link until one is discovered.
    "review.identity": (input) => ({
      id: "f".repeat(64),
      closed: false,
      ...("repo" in input.review
        ? { pr: `${input.review.repo.toLowerCase()}/${input.review.number}` }
        : {}),
    }),
  };
}

/** A revision as specs write it; the author is filled in when a spec does not care who wrote it. */
type RevisionFields = Omit<Revision, "author"> & { author?: Revision["author"] };

/** A local review as specs write it: revisions may omit authors, and `revisions` defaults to the selected one. */
type LocalReviewFields = Omit<
  LocalReview,
  "workspace" | "selected" | "revisions" | "base" | "tip" | "bookmarkTip"
> & {
  workspace?: WorkingCopy;
  selected: RevisionFields;
  revisions?: RevisionFields[];
  base?: RevisionFields;
  tip?: RevisionFields;
  bookmarkTip?: RevisionFields;
};

/** A local review in the `fixture` working copy, with the fields a spec does not care about filled in. */
export function localReviewFixture(fields: LocalReviewFields): LocalReview {
  return {
    ...fields,
    workspace: fields.workspace ?? { id: "fixture", name: "fixture", path: "/fixture" },
    selected: revisionFixture(fields.selected),
    revisions: (fields.revisions ?? [fields.selected]).map(revisionFixture),
    base: fields.base && revisionFixture(fields.base),
    tip: fields.tip && revisionFixture(fields.tip),
    bookmarkTip: fields.bookmarkTip && revisionFixture(fields.bookmarkTip),
  };
}

/** A PR as specs write it: only the head and base SHAs are required. */
type PullRequestFields = Partial<Omit<PullRequest, "head" | "base">> & {
  head: { sha: string; ref?: string };
  base: { sha: string; ref?: string };
};

/** A PR review of `patch`, for all changes unless `commit` names one, with the fields a spec does not care about filled in. */
export function prReviewFixture(
  fields: Omit<Partial<GitHubReview>, "pr"> & { pr: PullRequestFields; patch: string },
): GitHubReview {
  const pr: PullRequest = {
    number: 1,
    title: "Fixture PR",
    body: "",
    html_url: "",
    state: "open",
    draft: false,
    user: { login: "author" },
    ...fields.pr,
    head: { ref: "feature", ...fields.pr.head },
    base: { ref: "main", ...fields.pr.base },
  };
  return { commit: "all", commits: [], ...fields, pr };
}

/** A revision with a fixed author when the spec gives none. */
function revisionFixture(fields: RevisionFields): Revision {
  return {
    author: { name: "Reviewer", email: "reviewer@example.com", timestamp: "2026-10-15T00:00:00Z" },
    ...fields,
  };
}

/** An inbox list with no PRs that has just synced. */
function emptyList(): InboxList {
  return { prs: [], updatedAt: Date.now(), refreshing: false, truncated: false };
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
 * returned object to change an answer during a test. Pass `state` to seed or inspect what the fake saved.
 */
export async function fakeApi(
  target: Page | BrowserContext,
  overrides: Partial<ApiHandlers> = {},
  state: FakeState = fakeState(),
): Promise<ApiHandlers> {
  const handlers: ApiHandlers = { ...defaultApi(state), ...overrides };
  await target.route("**/api/trpc/**", (route) => answer(route, handlers));
  return handlers;
}

/** Hold a procedure's answer until `until` settles, then answer as before; for testing pending saves. */
export function holdUntil<Path extends keyof ApiHandlers>(
  api: ApiHandlers,
  path: Path,
  until: Promise<unknown>,
): void {
  const answer = api[path] as (input: unknown) => unknown;
  api[path] = (async (input: unknown) => {
    await until;
    return answer(input);
  }) as ApiHandlers[Path];
}

/** Both versions of one file, as the file-contents procedures answer. */
export type FileContents = Awaited<ReturnType<ApiHandlers["workspaces.contents"]>>;

/** What the server says for an agent review session it does not have. */
function noSession(): never {
  throw new Error("Review not found");
}

/**
 * A contents answer with neither file version, for specs that only render their patch.
 *
 * The real server always answers with both versions or fails. But a failure shows in Activity, and
 * empty versions would replace the patch's lines. The viewer treats an answer without versions as
 * loaded with nothing to add, which keeps the patch-only diff quiet, as these specs expect. Specs that
 * exercise full source use `serveContents`.
 */
function noSource(): FileContents {
  return {} as FileContents;
}

/** Answer file contents for PR and local reviews alike from the requested path. */
export function serveContents(
  api: ApiHandlers,
  answer: (path: string) => FileContents | Promise<FileContents>,
): void {
  api["pr.contents"] = (input) => answer(input.path);
  api["workspaces.contents"] = (input) => answer(input.path);
}

/**
 * Run `before` ahead of each file-contents answer in either kind of review, to hold or fail source loads.
 *
 * Like a newer Playwright route, a later call runs first; throwing fails the request with that message.
 */
export function beforeContents(
  api: ApiHandlers,
  before: (path: string) => void | Promise<void>,
): void {
  const pr = api["pr.contents"];
  const local = api["workspaces.contents"];
  api["pr.contents"] = async (input) => {
    await before(input.path);
    return pr(input);
  };
  api["workspaces.contents"] = async (input) => {
    await before(input.path);
    return local(input);
  };
}

/** Whether a request URL loads file contents, for `waitForRequest` and `waitForResponse`. */
export function isContents(url: string): boolean {
  return /\/api\/trpc\/(?:pr|workspaces)\.contents(?:\?|$)/.test(url);
}

/** Make a procedure fail with `message`, which the browser shows as the error. */
export function rejectWith(api: ApiHandlers, path: keyof ApiHandlers, message: string): void {
  api[path] = (() => {
    throw new Error(message);
  }) as never;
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
  if (!handler)
    return route.fulfill({
      status: 404,
      json: failure(`No mock for ${path}`, "NOT_FOUND", 404, path),
    });

  const raw = request.method() === "GET" ? url.searchParams.get("input") : request.postData();
  try {
    const data = await handler(raw ? JSON.parse(raw) : undefined);
    // A subscription is an EventSource: announce the connection, send each event, then end the stream.
    if (request.resourceType() === "eventsource") {
      const events = (data as unknown[]).map((event) => `data: ${JSON.stringify(event)}\n\n`);
      return await route.fulfill({
        contentType: "text/event-stream",
        body: ["event: connected\ndata: {}\n\n", ...events].join(""),
      });
    }
    await route.fulfill({ json: { result: { data } } });
  } catch (cause) {
    await route.fulfill({
      status: 400,
      json: failure(
        cause instanceof Error ? cause.message : String(cause),
        "BAD_REQUEST",
        400,
        path,
      ),
    });
  }
}

/** The error envelope tRPC's server sends, so the client raises it as a TRPCClientError with this message. */
function failure(message: string, code: string, httpStatus: number, path: string) {
  return { error: { message, code: -32600, data: { code, httpStatus, path } } };
}

/** Flatten nested router records into `[path, procedure]` pairs, such as `["pr.stack", …]`. */
type ProcedureEntries<Record, Prefix extends string = ""> = {
  [Key in keyof Record & string]: Record[Key] extends AnyProcedure
    ? [`${Prefix}${Key}`, Record[Key]]
    : ProcedureEntries<Record[Key], `${Prefix}${Key}.`>;
}[keyof Record & string];
