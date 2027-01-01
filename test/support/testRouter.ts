import { initTRPC } from "@trpc/server";
import type { Conversation, GitHubComment } from "../../src/shared/reviews/githubComments";
import type { Services } from "../../src/server/daemon/services";
import { startSession } from "../../src/server/agentSessions/agentSessionsRouter";
import type { AgentSession } from "../../src/shared/agentSessions/agentSessions";
import type { PullRequestRef } from "../../src/shared/reviews/reviews";
import { deleteWorkingCopy, upsertWorkingCopy } from "../../src/server/stores/workingCopyStore";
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
  type FakeWorkingCopyProvider,
  type FileChange,
} from "../fakes/FakeWorkingCopyProvider";

/** What the browser-test server holds for one test: the real services and the fakes behind them. */
export interface TestServer {
  services: Services;
  github: FakeGitHub;
  workingCopies: FakeWorkingCopyProvider;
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
  /** The head commit's message, which the PR's commit picker shows. */
  commitMessage?: string;
  /** The PR's branch, such as `second`, which stacked PRs use as their base. */
  headRef?: string;
  /** The branch the PR merges into, such as `main` or another PR's branch. */
  baseRef?: string;
  /** Whether GitHub requests the viewer's review, which puts the PR in the inbox's Needs Review tab. */
  reviewRequested?: boolean;
  /** When the PR was opened, such as `2026-10-01T00:00:00Z`. Older Biff snapshots don't have it. */
  createdAt?: string;
  /** When anything on the PR last changed; `2026-01-01T00:00:00Z` by default. */
  updatedAt?: string;
  /** `MERGED` or `CLOSED` for a finished PR. GitHub's searches don't find finished PRs. */
  state?: FakePullRequest["state"];
  /** When a finished PR merged or closed, such as eight days ago. */
  closedAt?: string;
}

/** What `pullRequests.update` can change; each field left out stays as it is. */
export interface PullRequestUpdate {
  alias: string;
  title?: string;
  /** The new base commit's SHA. */
  base?: string;
  /** GitHub's overall decision, such as `APPROVED` or `CHANGES_REQUESTED`. */
  reviewDecision?: string;
  /** GitHub's CI summary for the head, such as `Passing` or `Failing`. */
  checks?: string;
  /** Whether GitHub requests the viewer's review; turning it on dates a new request now. */
  reviewRequested?: boolean;
  /** Viewed checkboxes the viewer set on github.com, by path. Other paths keep their marks. */
  viewed?: Record<string, boolean>;
  /** `MERGED` or `CLOSED` to finish the PR now. GitHub's searches don't find finished PRs. */
  state?: FakePullRequest["state"];
}

/** A review submitted on GitHub. */
export interface ReviewInput {
  alias: string;
  author: string;
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED";
  body?: string;
  /** The head it reviewed; the PR's current head by default. */
  commitId?: string;
  /** When it was submitted, such as `2026-01-01T00:00:00Z`; now by default. */
  submittedAt?: string;
}

/** A comment written on GitHub: a general comment, or a line comment or reply in a review thread. */
export interface CommentInput {
  alias: string;
  body: string;
  author?: string;
  /** A line comment's file and line; without them, the comment is a general comment. */
  path?: string;
  line?: number;
  side?: "LEFT" | "RIGHT";
  /** The root line comment this one replies to. */
  inReplyTo?: number;
  /**
   * For an outdated line comment, the line it was on at an earlier head. Like GitHub, the comment
   * then has no current `line`.
   */
  originalLine?: number;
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
        upsertWorkingCopy(server.services.storage.db, copy.workingCopy);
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
        deleteWorkingCopy(server.services.storage.db, options.input.id);
      }),
  }),

  /** Agent sessions, which let an agent reply to the reader's threads on a working copy or a PR. */
  agentSessions: t.router({
    /**
     * Start a session on a working copy's unbookmarked review, or on `pr`, as `biff review start`
     * does.
     *
     * `agentSessions.start` first registers the path with real jj or Git, and a fake working copy has
     * no real repository. So this starts the session the same way for a registered working copy.
     */
    create: t.procedure
      .input(
        (input: unknown) =>
          input as { workingCopy: string; pr?: PullRequestRef; agentSession?: string },
      )
      .mutation((options): Promise<AgentSession> => {
        const { workingCopy, pr, agentSession } = options.input;
        return startSession(options.ctx.server.services, workingCopy, { pr }, agentSession ?? "");
      }),
  }),

  /** PRs on GitHub. */
  pullRequests: t.router({
    /**
     * Open a PR whose one commit changes `files`. The PR requests the viewer's review only when
     * `reviewRequested` is set.
     *
     * GitHub serves the diff from `files` unless `patch` is given, and each file's old and new text.
     */
    create: t.procedure
      .input((input: unknown) => input as PullRequestInput)
      .mutation((options): FakePullRequest => {
        const input = options.input;
        const head = input.head ?? "a".repeat(40);
        const base = input.base ?? "b".repeat(40);
        const pr = options.ctx.server.github.open(input.alias, {
          head,
          base,
          commits: [
            {
              ...commitAt(head),
              commit: { ...commitAt(head).commit, message: input.commitMessage ?? "Commit" },
            },
          ],
          title: input.title,
          author: input.author,
          body: input.body ?? "",
          patch: input.patch ?? gitPatch(input.files),
          // The PR's one commit makes the whole change, so its own diff is the PR's diff.
          commitPatches: { [head]: input.patch ?? gitPatch(input.files) },
          files: { [base]: side(input.files, "before"), [head]: side(input.files, "after") },
          changedFiles: Object.keys(input.files).length,
          ...(input.headRef === undefined ? {} : { headRef: input.headRef }),
          ...(input.baseRef === undefined ? {} : { baseRef: input.baseRef }),
          ...(input.state === undefined ? {} : { state: input.state }),
          ...(input.closedAt === undefined ? {} : { closedAt: input.closedAt }),
          // Like GitHub's lookup, a tracked PR belongs to My PRs when the viewer wrote it.
          tab:
            (input.author ?? "author") === options.ctx.server.github.login
              ? "authored"
              : "requested",
        });
        pr.activity.reviewRequested = input.reviewRequested ?? false;
        if (input.createdAt !== undefined) pr.summary.createdAt = input.createdAt;
        if (input.updatedAt !== undefined) pr.summary.updatedAt = input.updatedAt;
        return pr;
      }),

    /**
     * Change what GitHub reports about a PR: its title, review decision, CI summary, review request,
     * Viewed marks or state.
     *
     * Moving the base is a rebase onto a newer base: files keep their old text there, so the diff
     * stays the same.
     */
    update: t.procedure
      .input((input: unknown) => input as PullRequestUpdate)
      .mutation((options): FakePullRequest => {
        const github = options.ctx.server.github;
        const input = options.input;
        const pr = github.pr(input.alias);
        if (input.title !== undefined) pr.summary.title = input.title;
        if (input.reviewDecision !== undefined) pr.activity.reviewDecision = input.reviewDecision;
        if (input.checks !== undefined) pr.activity.checks = input.checks;
        if (input.reviewRequested !== undefined)
          pr.activity.reviewRequested = input.reviewRequested;
        if (input.viewed !== undefined) pr.viewed = { ...pr.viewed, ...input.viewed };
        if (input.base !== undefined) {
          pr.files[input.base] = pr.files[pr.base];
          pr.base = input.base;
        }
        if (input.state !== undefined) {
          pr.state = input.state;
          pr.closedAt = input.state === "OPEN" ? null : new Date(github.now()).toISOString();
        }
        pr.summary.updatedAt = new Date(github.now()).toISOString();
        return pr;
      }),

    /** What GitHub holds for a PR, such as its comments, reviews and Viewed marks. */
    read: t.procedure
      .input((input: unknown) => input as { alias: string })
      .query((options): FakePullRequest => options.ctx.server.github.pr(options.input.alias)),
  }),

  /** Comments on a PR, written on GitHub by other people. */
  comments: t.router({
    /** Add a comment, which Biff sees the next time it reads the PR's conversation. */
    create: t.procedure
      .input((input: unknown) => input as CommentInput)
      .mutation((options): GitHubComment => {
        const github = options.ctx.server.github;
        const input = options.input;
        const conversation = conversationOf(github.pr(input.alias));
        const id = github.nextId++;
        const comment: GitHubComment = {
          id,
          body: input.body,
          user: { login: input.author ?? "author" },
          html_url: `https://github.com/${input.alias.replace(/\/(\d+)$/, "/pull/$1")}#discussion_r${id}`,
          created_at: new Date(github.now()).toISOString(),
          ...(input.path === undefined
            ? {}
            : {
                path: input.path,
                side: input.side ?? "RIGHT",
                // GitHub records a current comment at the PR's head, and Biff anchors it there.
                ...(input.originalLine === undefined
                  ? {
                      line: input.line ?? 1,
                      original_line: input.line ?? 1,
                      commit_id: github.pr(input.alias).activity.head,
                      original_commit_id: github.pr(input.alias).activity.head,
                    }
                  : { line: null, original_line: input.originalLine }),
              }),
          ...(input.inReplyTo === undefined ? {} : { in_reply_to_id: input.inReplyTo }),
        };
        (input.path === undefined && input.inReplyTo === undefined
          ? conversation.comments
          : conversation.inline
        ).push(comment);
        // On GitHub, a new line comment starts a review thread, and the viewer may resolve it.
        if (input.path !== undefined && input.inReplyTo === undefined)
          github.pr(input.alias).threads.push({
            id: `PRRT_${id}`,
            isResolved: false,
            viewerCanResolve: true,
            viewerCanUnresolve: true,
            comments: { nodes: [{ databaseId: id }] },
          });
        // GitHub moves the PR's `updatedAt`, which tells Biff's next sync to read the conversation again.
        github.pr(input.alias).summary.updatedAt = comment.created_at!;
        return comment;
      }),

    /** Edit a comment's text, as its author would on GitHub. */
    update: t.procedure
      .input((input: unknown) => input as { alias: string; id: number; body: string })
      .mutation((options): void => {
        const input = options.input;
        const github = options.ctx.server.github;
        const pr = github.pr(input.alias);
        const conversation = conversationOf(pr);
        const comment = [...conversation.comments, ...conversation.inline].find(
          (entry) => entry.id === input.id,
        );
        if (!comment) throw new Error(`Comment not found: ${input.id}`);
        comment.body = input.body;
        const editedAt = new Date(github.now()).toISOString();
        const root = comment.in_reply_to_id ?? comment.id;
        const nodes = pr.threads.find((thread) => thread.comments.nodes[0]?.databaseId === root)
          ?.comments.nodes;
        if (!nodes) {
          pr.summary.updatedAt = editedAt;
          return;
        }
        // Editing a line comment doesn't move the PR's `updatedAt` on GitHub, so leave it. The
        // fake adds a thread's replies to `nodes` only when someone edits them.
        const node = nodes.find((entry) => entry.databaseId === comment.id);
        if (node) node.lastEditedAt = editedAt;
        else nodes.push({ databaseId: comment.id, lastEditedAt: editedAt });
      }),
  }),

  /** People GitHub suggests when the reader types `@` in a repository's comments. */
  users: t.router({
    /** Add a person to a repository's mention suggestions, such as `alice` in `example/project`. */
    create: t.procedure
      .input((input: unknown) => input as { repo: string; login: string; name?: string })
      .mutation((options): void => {
        const input = options.input;
        const users = (options.ctx.server.github.users[input.repo.toLowerCase()] ??= []);
        users.push({ login: input.login, name: input.name ?? null });
      }),
  }),

  /** Review threads on GitHub, each started by a line comment. */
  threads: t.router({
    /** Resolve or reopen a thread, or change whether the viewer may resolve it. */
    update: t.procedure
      .input(
        (input: unknown) =>
          input as { alias: string; root: number; resolved?: boolean; canResolve?: boolean },
      )
      .mutation((options): void => {
        const input = options.input;
        const thread = options.ctx.server.github
          .pr(input.alias)
          .threads.find((entry) => entry.comments.nodes[0]?.databaseId === input.root);
        if (!thread) throw new Error(`Thread not found: ${input.root}`);
        if (input.resolved !== undefined) thread.isResolved = input.resolved;
        if (input.canResolve !== undefined) thread.viewerCanResolve = input.canResolve;
      }),
  }),

  /** Reviews of a PR, submitted on GitHub. */
  reviews: t.router({
    /** Submit a review, which Biff sees the next time it reads the PR's conversation. */
    create: t.procedure
      .input((input: unknown) => input as ReviewInput)
      .mutation((options): GitHubComment => {
        const github = options.ctx.server.github;
        const input = options.input;
        const pr = github.pr(input.alias);
        const id = github.nextId++;
        const review: GitHubComment = {
          id,
          body: input.body ?? "",
          user: { login: input.author },
          html_url: `${pr.summary.url}#pullrequestreview-${id}`,
          state: input.state,
          submitted_at: input.submittedAt ?? new Date(github.now()).toISOString(),
          commit_id: input.commitId ?? pr.activity.head,
        };
        conversationOf(pr).reviews.push(review);
        pr.summary.updatedAt = new Date(github.now()).toISOString();
        return review;
      }),
  }),

  /** Screenshots on GitHub. PR descriptions and comments show them as images. */
  attachments: t.router({
    /** Add a screenshot. Biff serves it at `/api/github/attachment/<id>`. */
    create: t.procedure
      .input((input: unknown) => input as { id: string; contentType: string; body: string })
      .mutation((options): void => {
        const input = options.input;
        options.ctx.server.github.attachments[input.id] = {
          contentType: input.contentType,
          body: input.body,
        };
      }),
  }),

  /** CI checks on a PR's head. */
  checks: t.router({
    /** Add a failing check, which also makes GitHub's CI summary `Failing`. */
    create: t.procedure
      .input((input: unknown) => input as { alias: string; name: string; url: string })
      .mutation((options): void => {
        const input = options.input;
        const pr = options.ctx.server.github.pr(input.alias);
        pr.failedChecks.push({ name: input.name, url: input.url });
        pr.activity.checks = "Failing";
      }),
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
        // Save the old head's diff before the head changes. GitHub can still compare older commits,
        // and Biff asks for that diff when a reader comments from a tab opened earlier.
        pr.comparisons[`${pr.base}...${pr.activity.head}`] = pr.patch;
        pr.activity.head = head;
        pr.commits.push(commitAt(head));
        pr.files[pr.base] = { ...pr.files[pr.base], ...side(input.files, "before") };
        pr.files[head] = side(input.files, "after");
        pr.patch = input.patch ?? gitPatch(input.files);
        // A push's own diff is its files' changes from the base, the same as the PR's new diff.
        pr.commitPatches[head] = pr.patch;
        pr.changedFiles = Object.keys(input.files).length;
        pr.summary.updatedAt = new Date(github.now()).toISOString();
        return pr;
      }),
  }),

  /** Held reads of one file's contents in a working copy. They wait until the hold is deleted. */
  contentHolds: t.router({
    /** Hold reads of `path`'s contents. Returns the hold's ID. */
    create: t.procedure
      .input((input: unknown) => input as { path: string })
      .mutation((options): { id: number } => {
        const server = options.ctx.server;
        const hold = server.workingCopies.hold(options.input.path);
        const id = nextFault++;
        server.faults.set(id, hold.release);
        return { id };
      }),

    /** Let the held reads answer. */
    delete: t.procedure
      .input((input: unknown) => input as { id: number })
      .mutation((options): void => endFault(options.ctx.server, options.input.id)),
  }),

  /** Failing reads of one file's contents in a working copy. They fail until the failure is deleted. */
  contentFailures: t.router({
    /** Fail reads of `path`'s contents with `message`. Returns the failure's ID. */
    create: t.procedure
      .input((input: unknown) => input as { path: string; message: string })
      .mutation((options): { id: number } => {
        const server = options.ctx.server;
        const failure = server.workingCopies.fail(options.input.path, options.input.message);
        const id = nextFault++;
        server.faults.set(id, failure.stop);
        return { id };
      }),

    /** Let reads succeed again. */
    delete: t.procedure
      .input((input: unknown) => input as { id: number })
      .mutation((options): void => endFault(options.ctx.server, options.input.id)),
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

/**
 * The PR's conversation as GitHub holds it, where tests add comments and reviews.
 *
 * A PR described only by `activity.events` gets an explicit, empty conversation first.
 */
function conversationOf(pr: FakePullRequest): Conversation {
  pr.activity.conversation ??= { comments: [], inline: [], reviews: [] };
  return pr.activity.conversation;
}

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
