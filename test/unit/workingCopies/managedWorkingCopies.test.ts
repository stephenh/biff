import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runCommand } from "../../../src/server/daemon/commands";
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
    services = testServices(storage, github);
    copies = new ManagedWorkingCopies(storage, join(directory, "pool"), () => directory);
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
    await copies.stop();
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
    const result = copies.withWorktree(pr, head, base, async (cwd) => cwd, controller.signal);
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
      {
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
            line: 10001,
            endLine: 10001,
            commitId: head,
            baseCommitId: base,
            side: "RIGHT",
            excerpt: "replacement",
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
      },
      { ...services, managedWorkingCopies: copies },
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
      answerQuestion(turn, { ...services, managedWorkingCopies: copies }, async (cwd, prompt) => {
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
