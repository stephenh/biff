import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { runCommand } from "../../../src/server/daemon/commands";
import type { AgentTurn } from "../../../src/server/reviews/agentRuns";
import { stopServices, type Services } from "../../../src/server/daemon/services";
import { Storage } from "../../../src/server/database/storage";
import { answerQuestion } from "../../../src/server/insights/insights";
import { createCaller } from "../../../src/server/trpc/router";
import { commitAt, FakeGitHub, type FakePullRequest } from "../../fakes/FakeGitHub";
import { testServices } from "../../support/testServices";
import { ManagedWorkingCopies } from "../../../src/server/workingCopies/managedWorkingCopies";

describe("managedWorkingCopies", () => {
  const pr = { repo: "example/project", number: 12 };
  let directory: string;
  let storage: Storage;
  let services: Services;
  let github: FakeGitHub;
  let copies: ManagedWorkingCopies;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "biff-managed-"));
    storage = new Storage(":memory:");
    github = new FakeGitHub();
    copies = new ManagedWorkingCopies(storage, join(directory, "pool"), () => directory);
    services = testServices(storage, github, github.login, copies);
    await git("init", "-b", "main");
  });
  afterEach(async () => {
    jest.useRealTimers();
    if (copies !== services.managedWorkingCopies) await copies.stop();
    await stopServices(services);
    await rm(directory, { recursive: true, force: true });
  });

  test("two readers share a checkout when they request the same PR revision", async () => {
    // Given a single PR revision
    const head = await commit("First revision");
    // When two questions request that revision at the same time
    const paths = await Promise.all([read(head), read(head)]);
    // Then the paths agree
    expect(new Set(paths).size).toEqual(1);
  });

  test("startup cleanup removes an interrupted clone and unclaimed checkouts", async () => {
    // Given a question has claimed the latest checkout during startup
    const previous = await commit("Previous revision");
    const head = await commit("Current revision");
    const cwd = await read(head);
    const folder = dirname(cwd);
    // And a previous daemon left an unfinished clone and an old checkout
    await mkdir(join(folder, "cloning"));
    await mkdir(join(folder, `12-${previous}`));
    // And the folder contains an unrelated directory
    await mkdir(join(folder, "notes"));
    // When Biff cleans up after the previous daemon
    await copies.cleanOrphans();
    // Then Biff keeps the current checkout, the bare clone and the unrelated directory
    expect((await readdir(folder)).sort()).toEqual([`12-${head}`, "notes", "repo.git"]);
  });

  test("a second question keeps the checkout past its original expiration", async () => {
    // Given a checkout from the first question
    const head = await commit("First revision");
    jest.useFakeTimers();
    const cwd = await read(head);
    // And a marker so we can tell if Git recreates the checkout at the same path
    const marker = join(cwd, "marker");
    await writeFile(marker, "original");
    // When the reader asks again just before the checkout would expire
    jest.advanceTimersByTime(24 * 60 * 60_000 - 1);
    await read(head);
    // Then the original checkout still exists 24 hours after the first question
    jest.advanceTimersByTime(1);
    await waitForCleanup(cwd);
    expect(existsSync(marker)).toBe(true);
  });

  test("Biff removes the current checkout after 24 idle hours", async () => {
    // Given the last reader has finished
    const head = await commit("First revision");
    jest.useFakeTimers();
    const cwd = await read(head);
    // When a full day passes without a question
    jest.advanceTimersByTime(24 * 60 * 60_000);
    await waitForCleanup(cwd);
    // Then Biff has removed the checkout
    expect(existsSync(cwd)).toBe(false);
  });

  test("a question on a new head releases the previous idle checkout", async () => {
    // Given an idle checkout
    const cwd = await read(await commit("First revision"));
    // When a question uses a different head of the same PR
    await read(await commit("New revision"));
    // Then Biff has already removed the previous checkout
    expect(existsSync(cwd)).toBe(false);
  });

  test("Biff removes the old checkout after its last reader finishes", async () => {
    // Given two readers of the original head
    const head = await commit("First revision", { "example.ts": "original\n" });
    copies.observeHead("example/project/12", head, performance.now());
    const cwd = await copies.withWorktree(pr, head, head, async (path) => {
      await copies.withWorktree(pr, head, head, async () => {
        // And a third reader starts on the new head
        await read(await commit("New revision"));
      });
      // When the last reader finishes reading the original files
      await readFile(join(path, "example.ts"));
      return path;
    });
    // Then Biff removes the old checkout without waiting a day
    await waitForCleanup(cwd);
    expect(existsSync(cwd)).toBe(false);
  });

  test("Biff returns the answer before Git finishes removing the old checkout", async () => {
    // Given an agent is reading the original head
    const head = await commit("First revision");
    copies.observeHead("example/project/12", head, performance.now());
    const busy = Promise.withResolvers<void>();
    const blocked = Promise.withResolvers<void>();
    const answer = copies.withWorktree(pr, head, head, async (cwd) => {
      // And another question checks out the new head after a push
      await read(await commit("New revision"));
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
    const remote = github.open("example/project/12", { head: await commit("First revision") });
    const held = github.hold("conversation");
    const refresh = services.prSync.refresh(pr.repo, pr.number);
    await new Promise<void>((resolve) => setImmediate(resolve));
    // And a question checks out the new head
    remote.activity.head = await commit("New revision");
    const current = await read(remote.activity.head);
    // When GitHub finishes loading the conversation for the earlier refresh
    held.release();
    await refresh;
    await waitForCleanup(current);
    // Then Biff still has the checkout for the new head
    expect(existsSync(current)).toBe(true);
  });

  test("Biff removes the old checkout when a service reads the overview after a push", async () => {
    // Given the author pushed after the last question
    const cwd = await read(await commit("First revision"));
    github.open("example/project/12", { head: await commit("New revision") });
    // When any service reads the PR from GitHub
    await services.github.pullRequest("Example/Project", pr.number);
    await waitForCleanup(cwd);
    // Then Biff removes the old checkout
    expect(existsSync(cwd)).toBe(false);
  });

  test("a stack lookup releases the old checkout after a push", async () => {
    // Given the author pushed after the last question
    const cwd = await read(await commit("First revision"));
    github.open("example/project/12", { head: await commit("New revision") });
    // When GitHub lists the open PRs in the repository
    await services.github.openPullRequests(pr.repo);
    await waitForCleanup(cwd);
    // Then Biff removes the old checkout
    expect(existsSync(cwd)).toBe(false);
  });

  test("a refresh releases an old checkout while status and conversation are still loading", async () => {
    // Given the author pushed after the last question
    const cwd = await read(await commit("First revision"));
    github.open("example/project/12", { head: await commit("New revision") });
    // And GitHub delays the status and conversation
    const status = github.hold("status");
    const conversation = github.hold("conversation");
    // When GitHub returns the overview during a refresh
    const refresh = services.prSync.refresh(pr.repo, pr.number);
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      await waitForCleanup(cwd);
      // Then Biff has already removed the old checkout
      expect(existsSync(cwd)).toBe(false);
    } finally {
      status.release();
      conversation.release();
      await refresh;
    }
  });

  test("Biff keeps the overview's checkout when an older status arrives first", async () => {
    // Given the PR status still shows the old head
    const remote = github.open("example/project/12", { head: await commit("First revision") });
    const held = github.hold("pullRequest");
    // And GitHub hasn't listed the repository's open PRs yet
    const list = github.hold("openPullRequests");
    // And a question has already checked out the new head
    const head = await commit("New revision");
    const cwd = await read(head);
    // When the overview returns the new head after the status arrives
    const refresh = services.prSync.refresh(pr.repo, pr.number);
    await new Promise<void>((resolve) => setImmediate(resolve));
    remote.activity.head = head;
    held.release();
    await refresh;
    await waitForCleanup(cwd);
    // Then Biff keeps the checkout for the overview's head
    expect(existsSync(cwd)).toBe(true);
    list.release();
  });

  test("Biff uses the PR status to remove an old checkout when the overview fails", async () => {
    // Given a push after the last question
    const cwd = await read(await commit("First revision"));
    github.open("example/project/12", { head: await commit("New revision") });
    // And GitHub can only return the head through the status
    github.fail("pullRequest", "Overview unavailable");
    // When the reader refreshes the PR
    await services.prSync.refresh(pr.repo, pr.number);
    await waitForCleanup(cwd);
    // Then the old checkout is gone
    expect(existsSync(cwd)).toBe(false);
  });

  test("an old status cannot remove a newer checkout when the overview fails late", async () => {
    // Given the status returns before GitHub reports an overview failure
    const remote = github.open("example/project/12", { head: await commit("First revision") });
    const held = github.hold("pullRequest");
    github.fail("pullRequest", "Overview unavailable");
    const refresh = services.prSync.refresh(pr.repo, pr.number);
    await new Promise<void>((resolve) => setImmediate(resolve));
    // And a question checks out a new head
    remote.activity.head = await commit("New revision");
    const current = await read(remote.activity.head);
    // When the refresh falls back to the earlier status
    held.release();
    await refresh;
    await waitForCleanup(current);
    // Then the checkout for the new head remains
    expect(existsSync(current)).toBe(true);
  });

  test("tracking a PR after a push releases the old idle checkout", async () => {
    // Given a push after the last question
    const cwd = await read(await commit("First revision"));
    github.open("example/project/12", { head: await commit("New revision") });
    // When the inbox learns about the new head
    await services.inbox.track(pr.repo, pr.number);
    await waitForCleanup(cwd);
    // Then Biff removes the checkout for the old head
    expect(existsSync(cwd)).toBe(false);
  });

  test("inbox discovery releases the old checkout before other PRs finish loading", async () => {
    // Given an idle checkout and a push to a PR in the authored tab
    const cwd = await read(await commit("First revision"));
    github.open("example/project/12", { head: await commit("New revision"), tab: "authored" });
    // And the inbox must also fetch a second PR outside the search results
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
    // Given the inbox tracks a PR outside the search results
    const remote = github.open("example/project/12", {
      head: await commit("First revision"),
      tab: "authored",
      discoverable: false,
    });
    await services.inbox.track(pr.repo, pr.number);
    // And the author pushes after the last question
    const cwd = await read(remote.activity.head);
    remote.activity.head = await commit("New revision");
    // When the inbox refreshes tracked PRs
    await services.inbox.refresh("authored");
    await waitForCleanup(cwd);
    // Then Biff removes the old checkout
    expect(existsSync(cwd)).toBe(false);
  });

  test("Biff removes the old checkout when a reader opens an earlier commit after a push", async () => {
    // Given the last question used the first commit
    const first = await commit("First revision");
    const cwd = await read(first);
    // And the author pushed a new commit
    const head = await commit("New revision");
    github.open("example/project/12", { head, commits: [commitAt(first), commitAt(head)] });
    // When the reader opens the first commit
    await createCaller(services).pr.openDiff({ pr, commit: first });
    await waitForCleanup(cwd);
    // Then the old checkout is gone
    expect(existsSync(cwd)).toBe(false);
  });

  test("refreshing thread attachments after a push releases the old checkout", async () => {
    // Given a PR adds a file
    const base = await commit("Base");
    const head = await commit("Add example", { "example.ts": "new\n" });
    const remote = github.open("example/project/12", {
      head,
      base,
      patch: await patch(base, head),
    });
    // And a pending comment refers to the added line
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
    // And the author resets the PR to its base after the last question
    const cwd = await read(head, base);
    remote.activity.head = base;
    remote.patch = "";
    // When Biff refreshes the thread's location without another question
    await services.threadSync.refresh(pr.repo, pr.number);
    await waitForCleanup(cwd);
    // Then Biff removes the old checkout
    expect(existsSync(cwd)).toBe(false);
  });

  test("a delayed diff leaves the checkout in place after a force push restores its head", async () => {
    // Given a question checked out the original head
    const original = await commit("First revision");
    const cwd = await read(original);
    // And GitHub is preparing a diff for a subsequent push
    const pushed = await commit("New revision");
    github.open("example/project/12", { head: pushed });
    const held = github.hold("pullRequest");
    const opening = createCaller(services).pr.openDiff({ pr, commit: pushed });
    await new Promise<void>((resolve) => setImmediate(resolve));
    // And a second question sees the original head again after a force push
    await read(original);
    // When the earlier diff arrives
    held.release();
    await opening;
    await waitForCleanup(cwd);
    // Then Biff keeps the checkout for the restored head
    expect(existsSync(cwd)).toBe(true);
  });

  test("Biff removes the old checkout after a push while its reader waits for Git", async () => {
    // Given the first question is waiting for another Git operation
    const head = await commit("First revision");
    const busy = Promise.withResolvers<void>();
    const folder = join(directory, "pool", encodeURIComponent(pr.repo));
    const pending = storage.serialize(folder, () => busy.promise);
    const checkout = read(head);
    // When the PR refresh sees a push before Git starts the checkout
    github.open("example/project/12", { head: await commit("New revision") });
    try {
      await services.prSync.refresh(pr.repo, pr.number);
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
    const head = await commit("Shared revision");
    await read(head);
    copies.observeHead("example/project/13", head, performance.now());
    const other = await copies.withWorktree({ ...pr, number: 13 }, head, head, async (cwd) => cwd);
    // When the reader refreshes PR 12 after a push
    github.open("example/project/12", { head: await commit("Update PR 12") });
    await services.prSync.refresh(pr.repo, pr.number);
    await waitForCleanup(other);
    // Then PR 13 still has its checkout
    expect(existsSync(other)).toBe(true);
  });

  test("Biff keeps the newer checkout when GitHub returns an older head late", async () => {
    // Given a question is waiting for GitHub to return the old PR head
    const base = await commit("Base");
    const head = await commit("Add example", { "example.ts": "first\n" });
    github.open("example/project/12", { head, base });
    const held = github.hold("pullRequest");
    const answer = answerQuestion(questionAt(base, head, 1, "first"), services, async () => ({
      body: "Done",
    }));
    // And another question checks out the new head after a push
    // The fake reads the PR when we release the hold. Leave it at the old head for the first question.
    const latest = await commit("New revision");
    const current = await read(latest, base);
    // When GitHub returns the old head and the first question finishes
    held.release();
    await answer;
    await waitForCleanup(current);
    // Then only the new checkout and the bare clone remain
    expect((await readdir(dirname(current))).sort()).toEqual([`12-${latest}`, "repo.git"]);
  });

  test("Biff removes a stale checkout when a delayed question recreates it", async () => {
    // Given the PR has an idle checkout
    const base = await commit("Base");
    const head = await commit("Add example", { "example.ts": "first\n" });
    const cwd = await read(head, base);
    // And GitHub has prepared the old overview but the question is still waiting for it
    const remote = github.open("example/project/12", { head, base });
    const overview = await github.pullRequest(pr.repo, pr.number);
    const held = Promise.withResolvers<typeof overview>();
    const pullRequest = github.pullRequest.bind(github);
    let waiting = false;
    github.pullRequest = (...args) => {
      // Hold only the question's read, so the inbox can still sync the PR.
      if (waiting) return pullRequest(...args);
      waiting = true;
      return held.promise;
    };
    const answer = answerQuestion(questionAt(base, head, 1, "first"), services, async (path) => ({
      body: await readFile(join(path, "example.ts"), "utf8"),
    }));
    // And the inbox sees the new head and removes the only checkout
    remote.activity.head = await commit("New revision");
    await services.inbox.track(pr.repo, pr.number);
    await waitForCleanup(cwd);
    // When GitHub returns the old head, the question still reads its original revision
    held.resolve(overview);
    await answer;
    await waitForCleanup(cwd);
    // Then Biff removes the old checkout again without waiting for the idle timer
    expect(existsSync(cwd)).toBe(false);
  });

  test("Biff keeps an active checkout when a force push restores its head", async () => {
    // Given an agent is reading the original head
    const head = await commit("First revision");
    copies.observeHead("example/project/12", head, performance.now());
    const cwd = await copies.withWorktree(pr, head, head, async (path) => {
      // And another question uses the new head
      await read(await commit("New revision"));
      // When the author restores the original head before the agent finishes
      github.open("example/project/12", { head });
      await services.prSync.refresh(pr.repo, pr.number);
      return path;
    });
    await waitForCleanup(cwd);
    // Then the checkout is still available for the next question
    expect(existsSync(cwd)).toBe(true);
  });

  test("Biff rejects checkout when the remote lacks the requested commit", async () => {
    // Given a push moved the pull ref and the remote lacks the original commit
    const base = await commit("Base");
    await git("update-ref", "refs/pull/12/head", await commit("New revision"));
    const missing = "1".repeat(40);
    // When the agent requests the old head
    const result = read(missing, base);
    // Then Biff reports that it could not fetch the requested commit
    await expect(result).rejects.toThrow("Could not fetch PR commit 1111111");
  });

  test("Biff can compare the same PR head with a newer base", async () => {
    // Given a question checked out a PR that adds example.ts
    const base = await commit("Base");
    const head = await commit("Add example", { "example.ts": "new\n" });
    await read(head, base);
    // And main advances independently after the first clone
    await git("reset", "--hard", base);
    const updated = await commit("Advance main");
    // When a second conversation compares that base with the same PR head
    const diff = await copies.withWorktree(pr, head, updated, async (cwd) =>
      runCommand(["git", "diff", "--name-only", `${updated}...${head}`], { cwd }),
    );
    // Then Git still lists example.ts as a change in the PR
    expect(diff.trim()).toEqual("example.ts");
  });

  test("a pinned commit remains available after a force push and restart", async () => {
    // Given only GitHub's pull ref points to the fork commit
    const base = await commit("Base");
    const head = await commit("Fork", { "example.ts": "fork\n" });
    await publishFork(base, head);
    // And the author force pushes after Biff releases the checkout
    const previous = await read(head, base);
    await copies.stop();
    await git("update-ref", "refs/pull/12/head", base);
    // And Git prunes unreachable objects on both sides so only Biff's pin can keep the commit
    await git("reflog", "expire", "--expire=now", "--all");
    await git("gc", "--prune=now");
    await git("-C", join(dirname(previous), "repo.git"), "gc", "--prune=now");
    // When Biff recreates the worktree
    copies = new ManagedWorkingCopies(storage, join(directory, "pool"), () => directory);
    const cwd = await read(head, base);
    // Then it uses the pinned commit
    expect(await readFile(join(cwd, "example.ts"), "utf8")).toEqual("fork\n");
  });

  test("Biff stops preparing the checkout when the reader cancels the question", async () => {
    // Given the reader cancels the question as Biff chooses the Git remote
    const head = await commit("First revision");
    const controller = new AbortController();
    copies = new ManagedWorkingCopies(storage, join(directory, "cancelled"), () => {
      controller.abort(new Error("Question cancelled"));
      return directory;
    });
    // When the agent attempts to clone the repository
    const result = copies.withWorktree(pr, head, head, async (cwd) => cwd, controller.signal);
    // Then Biff reports why the reader cancelled the question
    await expect(result).rejects.toThrow("Question cancelled");
  });

  test("Claude sees the selected line near the end of a large diff", async () => {
    // Given the author rewrites all 10,001 lines of example.ts
    const base = await commit("Long file", { "example.ts": "filler\n".repeat(10_000) + "after\n" });
    const head = await commit("Rewrite file", {
      "example.ts": "changed\n".repeat(10_000) + "replacement\n",
    });
    github.open("example/project/12", { head, base });
    // When the reader asks about the last line and the provider echoes the prompt
    const answer = await answerQuestion(
      questionAt(base, head, 10001, "replacement"),
      services,
      async (_cwd, prompt) => ({ body: prompt }),
    );
    // Then the prompt includes the replacement on line 10,001
    expect(answer.body.includes("\n+replacement\n")).toBe(true);
  });

  test("managed clones and fetches ignore the user's URL rewrites", async () => {
    // Given only GitHub's pull ref points to the fork commit
    const base = await commit("Base");
    const head = await commit("Fork", { "example.ts": "fork\n" });
    await publishFork(base, head);
    // And a global Git rule redirects the test remote to a missing repository
    const config = join(directory, "gitconfig");
    await writeFile(config, `[url "file://${directory}/missing"]\n\tinsteadOf = ${directory}\n`);
    const previous = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = config;
    try {
      // When Biff clones the repository and fetches the fork commit
      const cwd = await read(head, base);
      // Then the checkout contains the fork's change
      expect(await readFile(join(cwd, "example.ts"), "utf8")).toEqual("fork\n");
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = previous;
    }
  });

  test("Biff checks out the selected revision even if the PR changes before checkout", async () => {
    // Given a question targets a fork commit
    const base = await commit("Base");
    const head = await commit("Fork", { "example.ts": "fork\n" });
    await publishFork(base, head);
    // And a push moves the pull ref before Biff fetches the commit
    await git("update-ref", "refs/pull/12/head", base);
    // When Biff prepares the checkout
    const cwd = await read(head, base);
    // Then the checkout contains the fork's original change
    expect(await readFile(join(cwd, "example.ts"), "utf8")).toEqual("fork\n");
  });

  test("Retry follows a moved line even before the reader reloads the PR", async () => {
    // Given the PR replaces the first line
    const base = await commit("Original", { "example.ts": "base\n" });
    const head = await commit("Replace line", { "example.ts": "fork\n" });
    const remote = await openPr(base, head);
    // And a question about the replacement failed
    const thread = await failQuestion(remote, "RIGHT");
    // And the author moves the line down without the reader refreshing the PR
    await push(remote, "intro\nfork\n");
    // When the reader retries and the provider echoes the prompt
    const prompt = await retry(thread, remote);
    // Then the prompt identifies line 2 on the after side of the diff
    expect(prompt.includes("Selection: example.ts:2-2 (after)")).toBe(true);
  });

  test("Retry keeps the original excerpt when the author rewrites the selected line", async () => {
    // Given the PR replaces the first line
    const base = await commit("Original", { "example.ts": "base\n" });
    const head = await commit("Replace line", { "example.ts": "fork\n" });
    const remote = await openPr(base, head);
    // And a question about the replacement failed
    const thread = await failQuestion(remote, "RIGHT");
    // And the author rewrites that line
    await push(remote, "rewritten\n");
    // When the reader retries the question
    const prompt = await retry(thread, remote);
    // Then the prompt includes the original comparison and the old text from line 1
    expect(
      prompt.includes(`Original selection at ${base}...${head}: example.ts:1-1 (after)\nfork`),
    ).toBe(true);
  });

  test("Retry identifies the original comparison for a deleted line after a push", async () => {
    // Given the PR replaces the first line
    const base = await commit("Original", { "example.ts": "base\n" });
    const head = await commit("Replace line", { "example.ts": "fork\n" });
    const remote = await openPr(base, head);
    // And a question about the deleted line failed
    const thread = await failQuestion(remote, "LEFT");
    // And the author changes its replacement
    await push(remote, "rewritten\n");
    // When the reader retries the question
    const prompt = await retry(thread, remote);
    // Then the prompt identifies line 1 on the before side of the original comparison
    expect(
      prompt.includes(`Original selection at ${base}...${head}: example.ts:1-1 (before)\nbase`),
    ).toBe(true);
  });

  /** Build an AI turn for a question about one line in the PR comparison. */
  function questionAt(base: string, head: string, line: number, excerpt: string): AgentTurn {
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

  /** Give the fake GitHub client the same file and diff as the local repository. */
  async function openPr(base: string, head: string) {
    const files: FakePullRequest["files"] = {};
    for (const sha of [base, head])
      files[sha] = {
        "example.ts": await runCommand(["git", "show", `${sha}:example.ts`], { cwd: directory }),
      };
    return github.open("example/project/12", {
      head,
      base,
      changedFiles: 1,
      files,
      patch: await patch(base, head),
    });
  }

  /** Leave an AI question ready for Retry on the requested side of line one. */
  async function failQuestion(remote: FakePullRequest, side: "LEFT" | "RIGHT") {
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
        commitId: remote.activity.head,
        baseCommitId: remote.base,
        body: "Why?",
        submissionId: crypto.randomUUID(),
      })
    ).threads[0];
    await services.agentRuns.drain();
    return thread;
  }

  /** Advance the test repository and the PR on GitHub without refreshing Biff. */
  async function push(remote: FakePullRequest, contents: string) {
    const latest = await commit("Update PR", { "example.ts": contents });
    remote.activity.head = latest;
    remote.commits.push(commitAt(latest));
    remote.patch = await patch(remote.base, latest);
    remote.files[latest] = { "example.ts": contents };
  }

  /** Return the Retry prompt after checking that example.ts matches the latest PR head. */
  async function retry(thread: AgentTurn["thread"], remote: FakePullRequest) {
    const api = createCaller(services);
    const expected = remote.files[remote.activity.head]["example.ts"];
    services.agentRuns.execute = (turn) =>
      answerQuestion(turn, services, async (cwd, prompt) => {
        if ((await readFile(join(cwd, "example.ts"), "utf8")) !== expected)
          throw new Error("Stale checkout");
        return { body: prompt };
      });

    await api.insights.retry({ pr, threadId: thread.id, runId: thread.run!.id });
    await services.agentRuns.drain();
    const result = (await api.review.discussion({ review: pr })).threads[0];
    // AgentRuns saves provider errors on the thread. A failed retry leaves the question as the last message.
    if (result.run?.error) throw new Error(result.run.error);
    return result.messages.at(-1)!.body;
  }

  /** Make a GitHub-style patch regardless of the developer's external diff tool or path prefixes. */
  async function patch(base: string, head: string) {
    return (
      (await git(
        "diff",
        "--no-ext-diff",
        "--no-color",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        base,
        head,
      )) + "\n"
    );
  }

  /** Create a commit and return its SHA. Omit the files to create an empty commit. */
  async function commit(message: string, files: Record<string, string> = {}) {
    for (const [path, contents] of Object.entries(files)) {
      await writeFile(join(directory, path), contents);
      await git("add", path);
    }
    await git("commit", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  }

  /** Model a fork so Git must fetch the PR head separately from the main branch. */
  async function publishFork(base: string, head: string) {
    await git("update-ref", `refs/pull/${pr.number}/head`, head);
    // A bare clone copies branches. Keep the fork commit off main so Biff has to fetch it by SHA.
    await git("reset", "--hard", base);
  }

  /** Simulate a fresh GitHub read and return the checkout path after the reader finishes. */
  async function read(head: string, base = head) {
    copies.observeHead("example/project/12", head, performance.now());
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
