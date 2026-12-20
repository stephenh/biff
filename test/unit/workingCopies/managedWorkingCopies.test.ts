import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { runCommand } from "../../../src/server/daemon/commands";
import type { AgentTurn } from "../../../src/server/agentSessions/agentRuns";
import { stopServices, type Services } from "../../../src/server/daemon/services";
import { Storage } from "../../../src/server/database/storage";
import { answerQuestion } from "../../../src/server/insights/insights";
import { createCaller } from "../../../src/server/trpc/router";
import { commitAt, FakeGitHub } from "../../fakes/FakeGitHub";
import { testServices } from "../../support/testServices";
import { ManagedWorkingCopies } from "../../../src/server/workingCopies/managedWorkingCopies";

describe("managedWorkingCopies", () => {
  const pr = { repo: "example/project", number: 12 };
  let directory: string;
  let storage: Storage;
  let services: Services;
  let github: FakeGitHub;
  let copies: ManagedWorkingCopies;
  let head: string;
  let base: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "biff-managed-"));
    storage = new Storage(":memory:");
    github = new FakeGitHub();
    copies = new ManagedWorkingCopies(storage, join(directory, "pool"), () => directory);
    services = testServices(storage, github, github.login, copies);
    await git("init", "-b", "main");
    await writeFile(join(directory, "example.ts"), "base\n");
    await git("add", "example.ts");
    await git("commit", "-m", "base");
    base = await git("rev-parse", "HEAD");
    // A fork's head is only reachable through GitHub's pull ref.
    await writeFile(join(directory, "example.ts"), "fork\n");
    await git("commit", "-am", "fork");
    head = await git("rev-parse", "HEAD");
    await git("update-ref", "refs/pull/12/head", head);
    await git("reset", "--hard", base);
  });
  afterEach(async () => {
    jest.useRealTimers();
    if (copies !== services.managedWorkingCopies) await copies.stop();
    await stopServices(services);
    await rm(directory, { recursive: true, force: true });
  });

  test("two readers share the same checkout", async () => {
    // Given two questions on the same PR revision
    const requests = [read(), read()];
    // When both obtain a checkout
    const paths = await Promise.all(requests);
    // Then the paths agree
    expect(new Set(paths).size).toEqual(1);
  });

  test("stopping one checkout manager leaves another manager's checkouts alone", async () => {
    // Given two managers share a database but keep their checkouts in separate directories
    const other = new ManagedWorkingCopies(storage, join(directory, "other"), () => directory);
    const cwd = await read();
    // When the other manager stops
    await other.stop();
    // Then the first manager still has its checkout
    expect(existsSync(cwd)).toBe(true);
  });

  test("startup cleanup removes an interrupted clone and unclaimed checkouts", async () => {
    // Given a question has already claimed a checkout during startup
    const cwd = await read();
    const folder = dirname(cwd);
    // And a previous daemon left an unfinished clone and an old checkout
    await mkdir(join(folder, "cloning"));
    await mkdir(join(folder, `12-${base}`));
    // And the folder contains an unrelated directory
    await mkdir(join(folder, "notes"));
    // When Biff cleans up after the previous daemon
    await copies.cleanOrphans();
    // Then Biff keeps the current checkout, the bare clone and the unrelated directory
    expect((await readdir(folder)).sort()).toEqual([`12-${head}`, "notes", "repo.git"]);
  });

  test("a second question keeps the checkout past its original expiration", async () => {
    // Given a checkout from the first question
    jest.useFakeTimers();
    const cwd = await read();
    // And a marker so we can tell if Git recreates the checkout at the same path
    const marker = join(cwd, "marker");
    await writeFile(marker, "original");
    // When the reader asks again just before the checkout would expire
    jest.advanceTimersByTime(24 * 60 * 60_000 - 1);
    await read();
    // Then the original checkout still exists 24 hours after the first question
    jest.advanceTimersByTime(1);
    await waitForCleanup(cwd);
    expect(existsSync(marker)).toBe(true);
  });

  test("Biff removes the current checkout after 24 idle hours", async () => {
    // Given the last reader has finished
    jest.useFakeTimers();
    const cwd = await read();
    // When a full day passes without a question
    jest.advanceTimersByTime(24 * 60 * 60_000);
    await waitForCleanup(cwd);
    // Then Biff has removed the checkout
    expect(existsSync(cwd)).toBe(false);
  });

  test("a question on a new head releases the previous idle checkout", async () => {
    // Given an idle checkout
    const cwd = await read();
    // When a question uses a different head of the same PR
    await copies.withWorktree(pr, base, base, async () => {});
    // Then Biff has already removed the previous checkout
    expect(existsSync(cwd)).toBe(false);
  });

  test("Biff removes the old checkout after its last reader finishes", async () => {
    // Given two readers of the original head
    const cwd = await copies.withWorktree(pr, head, base, async (path) => {
      await copies.withWorktree(pr, head, base, async () => {
        // And a third reader starts on the new head
        await copies.withWorktree(pr, base, base, async () => {});
      });
      // When the last reader finishes reading the original files
      await readFile(join(path, "example.ts"));
      return path;
    });
    // Then Biff removes the old checkout without waiting a day
    await waitForCleanup(cwd);
    expect(existsSync(cwd)).toBe(false);
  });

  test("an answer returns while checkout removal waits for Git", async () => {
    // Given an agent is reading the original head
    const busy = Promise.withResolvers<void>();
    const blocked = Promise.withResolvers<void>();
    const answer = copies.withWorktree(pr, head, base, async (cwd) => {
      // And a push supersedes its checkout
      await copies.withWorktree(pr, base, base, async () => {});
      // And another Git operation blocks removal
      void storage.serialize(dirname(cwd), () => busy.promise);
      blocked.resolve();
      return "answer";
    });
    await blocked.promise;
    try {
      // When the agent finishes while another Git operation holds the queue
      // Use the next event loop turn to detect a blocked answer without hanging the test.
      const nextTurn = new Promise<string>((resolve) => setImmediate(() => resolve("blocked")));
      const result = await Promise.race([answer, nextTurn]);
      // Then the reader gets the answer before Git finishes
      expect(result).toBe("answer");
    } finally {
      busy.resolve();
      await answer;
    }
  });

  test("a slow conversation refresh leaves a newer checkout in place", async () => {
    // Given GitHub returned the old head but the conversation is still loading
    const remote = github.open("example/project/12", { head, base });
    const held = github.hold("conversation");
    const refresh = services.prReads.refresh(pr.repo, pr.number);
    await new Promise<void>((resolve) => setImmediate(resolve));
    // And a question checks out the new head
    remote.activity.head = base;
    const current = await copies.withWorktree(pr, base, base, async (cwd) => cwd);
    // When GitHub finishes loading the conversation for the earlier refresh
    held.release();
    await refresh;
    await waitForCleanup(current);
    // Then Biff still has the checkout for the new head
    expect(existsSync(current)).toBe(true);
  });

  test("the PR status can release an old checkout when the overview fails", async () => {
    // Given a push after the last question
    const cwd = await read();
    github.open("example/project/12", { head: base, base });
    // And GitHub can only return the head through the status
    github.fail("pullRequest", "Overview unavailable");
    // When the reader refreshes the PR
    await services.prReads.refresh(pr.repo, pr.number);
    await waitForCleanup(cwd);
    // Then the old checkout is gone
    expect(existsSync(cwd)).toBe(false);
  });

  test("an old status cannot remove a newer checkout when the overview fails late", async () => {
    // Given the status returns before GitHub reports an overview failure
    const remote = github.open("example/project/12", { head, base });
    const held = github.hold("pullRequest");
    github.fail("pullRequest", "Overview unavailable");
    const refresh = services.prReads.refresh(pr.repo, pr.number);
    await new Promise<void>((resolve) => setImmediate(resolve));
    // And a question checks out a new head
    remote.activity.head = base;
    const current = await copies.withWorktree(pr, base, base, async (cwd) => cwd);
    // When the refresh falls back to the earlier status
    held.release();
    await refresh;
    await waitForCleanup(current);
    // Then the checkout for the new head remains
    expect(existsSync(current)).toBe(true);
  });

  test("tracking a PR after a push releases the old idle checkout", async () => {
    // Given a push after the last question
    const cwd = await read();
    github.open("example/project/12", { head: base, base });
    // When the inbox learns about the new head
    await services.inbox.track(pr.repo, pr.number);
    await waitForCleanup(cwd);
    // Then Biff removes the checkout for the old head
    expect(existsSync(cwd)).toBe(false);
  });

  test("inbox discovery releases the old checkout before other PRs finish loading", async () => {
    // Given an idle checkout and a push to a PR in the authored tab
    const cwd = await read();
    github.open("example/project/12", { head: base, base });
    // And the inbox must also fetch another PR that search no longer returns
    github.open("example/project/13", { tab: "authored", discoverable: false });
    await services.inbox.track(pr.repo, 13);
    const held = github.hold("trackedPullRequests");
    // When discovery sees the push while the second request waits
    const refresh = services.inbox.refresh("authored");
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      await waitForCleanup(cwd);
      // Then Biff has already removed the old checkout
      expect(existsSync(cwd)).toBe(false);
    } finally {
      held.release();
      await refresh;
    }
  });

  test("inbox polling releases the old checkout for a PR outside search results", async () => {
    // Given the inbox tracks a PR that search no longer returns
    const remote = github.open("example/project/12", {
      head,
      base,
      tab: "authored",
      discoverable: false,
    });
    await services.inbox.track(pr.repo, pr.number);
    // And the author pushes after the last question
    const cwd = await read();
    remote.activity.head = base;
    // When the inbox refreshes tracked PRs
    await services.inbox.refresh("authored");
    await waitForCleanup(cwd);
    // Then Biff removes the old checkout
    expect(existsSync(cwd)).toBe(false);
  });

  test("opening the diff after a push releases the previous checkout", async () => {
    // Given a push after the last question
    const cwd = await read();
    github.open("example/project/12", { head: base, base });
    // When the reader opens the new commit
    await createCaller(services).pr.openDiff({ pr, commit: base });
    await waitForCleanup(cwd);
    // Then the old checkout is gone
    expect(existsSync(cwd)).toBe(false);
  });

  test("refreshing thread attachments after a push releases the old checkout", async () => {
    // Given a pending comment on the old head
    const remote = github.open("example/project/12", { head, base, patch: await patch(head) });
    await services.threadSync.savePendingReview(pr.repo, pr.number, {
      commitId: head,
      body: "",
      comments: [
        {
          id: crypto.randomUUID(),
          path: "example.ts",
          line: 1,
          side: "RIGHT",
          body: "Why?",
          baseCommitId: base,
        },
      ],
    });
    // And the author pushes after the last question
    const cwd = await read();
    remote.activity.head = base;
    remote.patch = "";
    // When Biff refreshes the thread's location without another question
    await services.threadSync.refresh(pr.repo, pr.number);
    await waitForCleanup(cwd);
    // Then Biff removes the old checkout
    expect(existsSync(cwd)).toBe(false);
  });

  test("an older diff that finishes loading after a push leaves the new checkout in place", async () => {
    // Given GitHub is still preparing a diff for the old head
    const remote = github.open("example/project/12", { head, base });
    const oldDiff = await github.pullRequestDiff(pr.repo, pr.number, head);
    const held = Promise.withResolvers<typeof oldDiff>();
    github.pullRequestDiff = () => held.promise;
    const opening = createCaller(services).pr.openDiff({ pr, commit: head });
    await new Promise<void>((resolve) => setImmediate(resolve));
    // And a question starts after a push
    remote.activity.head = base;
    const current = await copies.withWorktree(pr, base, base, async (cwd) => cwd);
    // When the earlier diff arrives
    held.resolve(oldDiff);
    await opening;
    await waitForCleanup(current);
    // Then Biff still has the checkout for the new head
    expect(existsSync(current)).toBe(true);
  });

  test("Biff removes the old checkout after a queued reader finishes", async () => {
    // Given the first question is waiting for another Git operation
    const busy = Promise.withResolvers<void>();
    const folder = join(directory, "pool", encodeURIComponent(pr.repo));
    const pending = storage.serialize(folder, () => busy.promise);
    const checkout = read();
    // When the PR refresh sees a push before Git starts the checkout
    github.open("example/project/12", { head: base, base });
    try {
      await services.prReads.refresh(pr.repo, pr.number);
    } finally {
      busy.resolve();
      await pending;
    }
    // Then Biff removes the original checkout without waiting for the idle timer
    const cwd = await checkout;
    await waitForCleanup(cwd);
    expect(existsSync(cwd)).toBe(false);
  });

  test("a PR refresh keeps other PRs' checkouts in the same repository", async () => {
    // Given two PRs share a commit
    await read();
    const other = await copies.withWorktree({ ...pr, number: 13 }, head, base, async (cwd) => cwd);
    // When the reader refreshes PR 12 after a push
    github.open("example/project/12", { head: base, base });
    await services.prReads.refresh(pr.repo, pr.number);
    await waitForCleanup(other);
    // Then PR 13 still has its checkout
    expect(existsSync(other)).toBe(true);
  });

  test("a slow question cannot evict a newer question's checkout", async () => {
    // Given a question is waiting for GitHub to return the old PR head
    const remote = github.open("example/project/12", { head, base });
    const overview = await github.pullRequest(pr.repo, pr.number);
    const held = Promise.withResolvers<typeof overview>();
    github.pullRequest = () => held.promise;
    const answer = answerQuestion(questionAt(1, "fork"), services, async () => ({ body: "Done" }));
    // And another question checks out the new head after a push
    remote.activity.head = base;
    const current = await copies.withWorktree(pr, base, base, async (cwd) => cwd);
    // When GitHub returns the old head and the first question finishes
    held.resolve(overview);
    await answer;
    await waitForCleanup(current);
    // Then only the new checkout and the bare clone remain
    expect((await readdir(dirname(current))).sort()).toEqual([`12-${base}`, "repo.git"]);
  });

  test("Biff keeps an active checkout when a force push restores its head", async () => {
    // Given an agent is reading the original head
    const cwd = await copies.withWorktree(pr, head, base, async (path) => {
      // And another question uses the new head
      await copies.withWorktree(pr, base, base, async () => {});
      // When the author restores the original head before the agent finishes
      github.open("example/project/12", { head, base });
      await services.prReads.refresh(pr.repo, pr.number);
      return path;
    });
    await waitForCleanup(cwd);
    // Then the checkout is still available for the next question
    expect(existsSync(cwd)).toBe(true);
  });

  test("Biff rejects checkout when the remote lacks the requested commit", async () => {
    // Given a push moved the pull ref and the remote lacks the original commit
    await git("update-ref", "refs/pull/12/head", base);
    head = "1".repeat(40);
    // When the agent requests the old head
    const result = read();
    // Then the agent cannot read the new revision by mistake
    await expect(result).rejects.toThrow("Could not fetch PR commit 1111111");
  });

  test("the same head can be reviewed after the base branch advances", async () => {
    // Given a warm checkout and a base commit created after the first clone
    await read();
    await git("commit", "--allow-empty", "-m", "Advance main");
    const updated = await git("rev-parse", "HEAD");
    // When a second conversation compares that base with the same PR head
    const diff = await copies.withWorktree(pr, head, updated, async (cwd) =>
      runCommand(["git", "diff", "--name-only", `${updated}...${head}`], { cwd }),
    );
    // Then Git can compute that comparison in the existing checkout
    expect(diff.trim()).toEqual("example.ts");
  });

  test("a pinned commit remains available after a force push and restart", async () => {
    // Given a released worktree and a PR that no longer references the reviewed commit
    await read();
    await copies.stop();
    await git("update-ref", "refs/pull/12/head", base);
    // When Biff recreates the worktree
    copies = new ManagedWorkingCopies(storage, join(directory, "pool"), () => directory);
    const cwd = await read();
    // Then it uses the pinned commit
    expect(await readFile(join(cwd, "example.ts"), "utf8")).toEqual("fork\n");
  });

  test("rejects checkout preparation when the reader cancels the question", async () => {
    // Given a turn that is cancelled as its remote is chosen
    const controller = new AbortController();
    copies = new ManagedWorkingCopies(storage, join(directory, "pool"), () => {
      controller.abort(new Error("Question cancelled"));
      return directory;
    });
    // When the agent attempts to clone the repository
    const result = copies.withWorktree(pr, head, base, async (cwd) => cwd, {
      signal: controller.signal,
    });
    // Then checkout preparation fails with the reason for cancellation
    await expect(result).rejects.toThrow("Question cancelled");
  });

  test("Claude sees the change around a late selection in a large diff", async () => {
    // Given a long addition followed by a change on the last line
    await writeFile(join(directory, "example.ts"), "filler\n".repeat(10_000) + "after\n");
    await git("commit", "-am", "Long addition");
    base = await git("rev-parse", "HEAD");
    await writeFile(join(directory, "example.ts"), "changed\n".repeat(10_000) + "replacement\n");
    await git("commit", "-am", "Change the last line");
    head = await git("rev-parse", "HEAD");
    await git("update-ref", "refs/pull/12/head", head);
    github.open("example/project/12", { head, base });
    // When the reader asks about the last line and the provider echoes the prompt
    const answer = await answerQuestion(
      questionAt(10001, "replacement"),
      services,
      async (_cwd, prompt) => ({ body: prompt }),
    );
    // Then the diff includes the selected addition even beyond the prompt's character budget
    expect(answer.body.includes("\n+replacement\n")).toBe(true);
  });

  test("managed clones and fetches ignore the user's URL rewrites", async () => {
    // Given a global Git rule that redirects the test remote to a missing repository
    const config = join(directory, "gitconfig");
    await writeFile(config, `[url "file://${directory}/missing"]\n\tinsteadOf = ${directory}\n`);
    const previous = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = config;
    try {
      // When Biff clones the repository and fetches the fork commit
      const cwd = await read();
      // Then the checkout contains the fork's change
      expect(await readFile(join(cwd, "example.ts"), "utf8")).toEqual("fork\n");
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = previous;
    }
  });

  test("Biff checks out the selected revision even if the PR changes before checkout", async () => {
    // Given a push that moved the pull ref after the turn chose a comparison
    await git("update-ref", "refs/pull/12/head", base);
    // When Biff prepares the checkout
    const cwd = await read();
    // Then Claude sees the revision that matches the diff
    expect(await readFile(join(cwd, "example.ts"), "utf8")).toEqual("fork\n");
  });

  test("Retry follows a moved line even before the reader reloads the PR", async () => {
    // Given a failed question on line 1 and a push moving that line to line 2
    const retry = await failedQuestionAfterPush("intro\nfork\n");
    // When the reader retries and the provider echoes the prompt
    const prompt = await retry();
    // Then Claude gets the current coordinates
    expect(prompt.includes("Selection: example.ts:2-2 (after)")).toBe(true);
  });

  test("Retry uses the latest checkout when the selected text was rewritten", async () => {
    // Given a failed question whose original line no longer matches
    const retry = await failedQuestionAfterPush("rewritten\n");
    // When Claude reads the checkout and the prompt
    const prompt = await retry();
    // Then the original selection is historical context for the new code
    expect(
      prompt.includes(`Original selection at ${base}...${head}: example.ts:1-1 (after)\nfork`),
    ).toBe(true);
  });

  test("a question about a deletion identifies the original comparison after a push", async () => {
    // Given a question on the deleted line and a push that changes its replacement
    const retry = await failedQuestionAfterPush("rewritten\n", "LEFT");
    // When the reader retries the question
    const prompt = await retry();
    // Then the original excerpt names the before side of the original comparison
    expect(
      prompt.includes(`Original selection at ${base}...${head}: example.ts:1-1 (before)\nbase`),
    ).toBe(true);
  });

  /** Ask about one line in the current test comparison. */
  function questionAt(line: number, excerpt: string): AgentTurn {
    return {
      pr,
      signal: new AbortController().signal,
      ready: async () => {},
      thread: {
        id: crypto.randomUUID(),
        kind: "insight",
        insightKind: "question",
        resolved: false,
        humanChangeVersion: 0,
        anchor: {
          path: "example.ts",
          line,
          endLine: line,
          commitId: head,
          baseCommitId: base,
          side: "RIGHT",
          excerpt,
        },
        messages: [
          {
            id: crypto.randomUUID(),
            author: "user",
            body: "Why replace this?",
            sequence: 1,
            createdAt: new Date().toISOString(),
          },
        ],
      },
    };
  }

  /**
   * Leave a question awaiting Retry, then push new code without refreshing the discussion.
   *
   * The provider checks the actual checkout before echoing the prompt for the test.
   */
  async function failedQuestionAfterPush(contents: string, side: "LEFT" | "RIGHT" = "RIGHT") {
    const remote = github.open("example/project/12", {
      head,
      base,
      changedFiles: 1,
      files: { [head]: { "example.ts": "fork\n" }, [base]: { "example.ts": "base\n" } },
      patch: await patch(head),
    });
    const api = createCaller(services);
    await api.pr.openDiff({ pr });
    await api.review.discussion({ review: pr });
    services.agentRuns.execute = async () => {
      throw new Error("Offline");
    };
    const thread = (
      await api.insights.ask({
        pr,
        path: "example.ts",
        side,
        line: 1,
        commitId: head,
        baseCommitId: base,
        body: "Why?",
        submissionId: crypto.randomUUID(),
      })
    ).threads[0];
    await services.agentRuns.drain();

    await writeFile(join(directory, "example.ts"), contents);
    await git("commit", "-am", "Update PR");
    const latest = await git("rev-parse", "HEAD");
    await git("update-ref", "refs/pull/12/head", latest);
    remote.activity.head = latest;
    remote.commits.push(commitAt(latest));
    remote.patch = await patch(latest);
    remote.files[latest] = { "example.ts": contents };
    services.agentRuns.execute = (turn) =>
      answerQuestion(turn, services, async (cwd, prompt) => {
        if ((await readFile(join(cwd, "example.ts"), "utf8")) !== contents)
          throw new Error("Stale checkout");
        return { body: prompt };
      });

    return async () => {
      await api.insights.retry({ pr, threadId: thread.id, runId: thread.run!.id });
      await services.agentRuns.drain();
      const result = (await api.review.discussion({ review: pr })).threads[0];
      if (result.run?.error) throw new Error(result.run.error);
      return result.messages.at(-1)!.body;
    };
  }

  /** Make a GitHub-style patch regardless of the developer's external diff tool or path prefixes. */
  async function patch(commit: string) {
    return (
      (await git(
        "diff",
        "--no-ext-diff",
        "--no-color",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        base,
        commit,
      )) + "\n"
    );
  }

  async function read() {
    return copies.withWorktree(pr, head, base, async (cwd) => cwd);
  }

  /** Wait for Git to finish earlier removals in this repository's queue. */
  async function waitForCleanup(cwd: string) {
    await storage.serialize(dirname(cwd), async () => {});
  }

  async function git(...args: string[]) {
    return (
      await runCommand(
        [
          "git",
          "-c",
          "user.name=Biff",
          "-c",
          "user.email=biff@example.com",
          "-c",
          "commit.gpgSign=false",
          ...args,
        ],
        { cwd: directory },
      )
    ).trim();
  }
});
