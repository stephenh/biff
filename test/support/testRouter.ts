import { initTRPC } from "@trpc/server";
import type { Services } from "../../src/server/daemon/services";
import { deleteWorkspace, upsertWorkspace } from "../../src/server/workspaces/workspaceStore";
import {
  commitAt,
  type FakeGitHub,
  type FakePullRequest,
  type GitHubMethod,
} from "../fakes/FakeGitHub";
import {
  gitPatch,
  type FakeWorkingCopy,
  type FakeWorkingCopyOptions,
  type FakeWorkspaceProvider,
  type FileChange,
} from "../fakes/FakeWorkspaceProvider";

/** What the browser-test server holds for one test: the real services and the fakes behind them. */
export interface TestServer {
  services: Services;
  github: FakeGitHub;
  workingCopies: FakeWorkspaceProvider;
  /** Every GitHub hold and failure in this test, by ID, with the function that ends it. */
  faults: Map<number, () => void>;
  /** End every hold and failure, then replace the database, the fakes and the services with fresh ones. */
  reset(): Promise<void>;
}

/** A PR as a test creates it: its alias and changed files, and any field the test cares about. */
export interface PullRequestInput {
  /** Such as `example/repo/1`. */
  alias: string;
  files: Record<string, FileChange>;
  title?: string;
  author?: string;
  body?: string;
  /** The head commit's SHA, 40 hex digits. */
  head?: string;
  /** The base commit's SHA, 40 hex digits. */
  base?: string;
  /** A hand-written diff, for shapes `files` can't express, such as a rename. */
  patch?: string;
}

/** A push to a PR: its changed files after the push, and optionally the new head's SHA. */
export interface PushInput {
  alias: string;
  files: Record<string, FileChange>;
  head?: string;
  patch?: string;
}

/** A GitHub method to hold or fail, limited to calls that pass `argument` when it is set. */
export interface FaultInput {
  method: GitHubMethod;
  argument?: string | number;
}

const t = initTRPC.context<{ server: TestServer }>().create();
let nextFault = 1;

/**
 * Test-only procedures that browser specs use to arrange state the real API can't create.
 *
 * Only `test/support/browserServer.ts` mounts this router; `src/server/daemon/index.ts` never does.
 * Every procedure creates, reads, updates or deletes one kind of thing. There are no scenario or
 * seed procedures: each test arranges exactly the data it needs in its own `// Given` section.
 * See test/README.md.
 */
export const testRouter = t.router({
  /** Start the next test from an empty database and empty fakes. */
  reset: t.procedure.mutation(async (options): Promise<void> => {
    await options.ctx.server.reset();
  }),

  /** Working copies: one bookmark whose single commit changes some files. */
  workingCopies: t.router({
    /** Register a working copy, as `biff` does for a jj repository. */
    create: t.procedure
      .input((input: unknown) => input as FakeWorkingCopyOptions)
      .mutation((options): FakeWorkingCopy => {
        const server = options.ctx.server;
        if (server.workingCopies.workingCopies.has(options.input.id))
          throw new Error(`Working copy already exists: ${options.input.id}`);
        const copy = server.workingCopies.save(options.input);
        upsertWorkspace(server.services.storage.db, copy.workspace);
        return copy;
      }),

    /** Replace a working copy's change with a new commit, as amending it in jj would. */
    update: t.procedure
      .input((input: unknown) => input as FakeWorkingCopyOptions)
      .mutation((options): FakeWorkingCopy => {
        const server = options.ctx.server;
        if (!server.workingCopies.workingCopies.has(options.input.id))
          throw new Error(`Working copy not found: ${options.input.id}`);
        return server.workingCopies.save(options.input);
      }),

    /** Unregister a working copy and forget its files. */
    delete: t.procedure
      .input((input: unknown) => input as { id: string })
      .mutation((options): void => {
        const server = options.ctx.server;
        server.workingCopies.workingCopies.delete(options.input.id);
        deleteWorkspace(server.services.storage.db, options.input.id);
      }),
  }),

  /** PRs on GitHub. */
  pullRequests: t.router({
    /**
     * Open a PR whose one commit changes `files`, requesting the viewer's review.
     *
     * GitHub serves the diff from `files` unless `patch` is given, and each file's old and new text.
     */
    create: t.procedure
      .input((input: unknown) => input as PullRequestInput)
      .mutation((options): FakePullRequest => {
        const input = options.input;
        const head = input.head ?? "a".repeat(40);
        const base = input.base ?? "b".repeat(40);
        return options.ctx.server.github.open(input.alias, {
          head,
          base,
          title: input.title,
          author: input.author,
          body: input.body ?? "",
          patch: input.patch ?? gitPatch(input.files),
          files: { [base]: side(input.files, "before"), [head]: side(input.files, "after") },
          changedFiles: Object.keys(input.files).length,
        });
      }),

    /** What GitHub holds for a PR, such as its comments, reviews and Viewed marks. */
    read: t.procedure
      .input((input: unknown) => input as { alias: string })
      .query((options): FakePullRequest => options.ctx.server.github.pr(options.input.alias)),
  }),

  /** Pushes to a PR's branch. */
  pushes: t.router({
    /**
     * Push a new head whose diff from the PR's base changes `files`.
     *
     * Without `head`, the new SHA counts commits: the second commit is `c…c2`, the third `c…c3`.
     */
    create: t.procedure
      .input((input: unknown) => input as PushInput)
      .mutation((options): FakePullRequest => {
        const github = options.ctx.server.github;
        const input = options.input;
        const pr = github.pr(input.alias);
        const head = input.head ?? String(pr.commits.length + 1).padStart(40, "c");
        pr.activity.head = head;
        pr.commits.push(commitAt(head));
        pr.files[pr.base] = { ...pr.files[pr.base], ...side(input.files, "before") };
        pr.files[head] = side(input.files, "after");
        pr.patch = input.patch ?? gitPatch(input.files);
        pr.changedFiles = Object.keys(input.files).length;
        pr.summary.updatedAt = new Date(github.now()).toISOString();
        return pr;
      }),
  }),

  /** Calls to a GitHub method that wait until the hold is deleted. */
  githubHolds: t.router({
    /** Hold calls to a method, such as `contents` for one path. Returns the hold's ID. */
    create: t.procedure
      .input((input: unknown) => input as FaultInput)
      .mutation((options): { id: number } => {
        const server = options.ctx.server;
        const hold = server.github.hold(options.input.method, options.input.argument);
        const id = nextFault++;
        server.faults.set(id, hold.release);
        return { id };
      }),

    /** Let the held calls answer. */
    delete: t.procedure
      .input((input: unknown) => input as { id: number })
      .mutation((options): void => endFault(options.ctx.server, options.input.id)),
  }),

  /** Calls to a GitHub method that fail until the failure is deleted. */
  githubFailures: t.router({
    /** Fail calls to a method with `message`. Returns the failure's ID. */
    create: t.procedure
      .input((input: unknown) => input as FaultInput & { message: string })
      .mutation((options): { id: number } => {
        const server = options.ctx.server;
        const input = options.input;
        const failure = server.github.fail(input.method, input.message, input.argument);
        const id = nextFault++;
        server.faults.set(id, failure.stop);
        return { id };
      }),

    /** Let calls succeed again. */
    delete: t.procedure
      .input((input: unknown) => input as { id: number })
      .mutation((options): void => endFault(options.ctx.server, options.input.id)),
  }),
});

export type TestRouter = typeof testRouter;

/** End one hold or failure by its ID. An ID that names neither is a mistake in the test, so it throws. */
function endFault(server: TestServer, id: number): void {
  const end = server.faults.get(id);
  if (!end) throw new Error(`No GitHub hold or failure with ID ${id}`);
  server.faults.delete(id);
  end();
}

/** One side of each file, by path, leaving out files that don't exist on that side. */
function side(files: Record<string, FileChange>, which: keyof FileChange): Record<string, string> {
  return Object.fromEntries(
    Object.entries(files).flatMap(([path, file]) => {
      const text = file[which];
      return text === undefined ? [] : [[path, text]];
    }),
  );
}
