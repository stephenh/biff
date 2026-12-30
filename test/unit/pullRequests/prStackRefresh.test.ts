import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { FakeGitHub } from "../../fakes/FakeGitHub";
import { Storage } from "../../../src/server/database/storage";
import { stopServices, type Services } from "../../../src/server/daemon/services";
import { testServices } from "../../support/testServices";

describe("prStackRefresh", () => {
  let storage: Storage;
  let github: FakeGitHub;
  let services: Services;
  const repo = "example/project";

  beforeEach(() => {
    storage = new Storage(":memory:");
    github = new FakeGitHub();
    // PR 20 is stacked on PR 10. The inbox's search finds neither.
    github.open("example/project/10", {
      baseRef: "main",
      headRef: "first",
      discoverable: false,
    });
    github.open("example/project/20", {
      baseRef: "first",
      headRef: "second",
      discoverable: false,
    });
    services = testServices(storage, github);
  });
  afterEach(async () => {
    await stopServices(services);
  });

  test("a stack includes PRs missing from the inbox", async () => {
    // Given Biff has saved none of the stack's PRs
    // When the reader opens the top PR, which refreshes the stack
    await refresh(20);
    // Then the stack holds both PRs, base first
    expect(stackNumbers(20)).toEqual([10, 20]);
  });

  test("refreshing a PR also refreshes its stack", async () => {
    // Given Biff has saved none of the stack's PRs
    // When Biff refreshes the top PR, as its page does
    await services.prReads.refresh(repo, 20);
    await services.prReads.drain();
    // Then the stack holds both PRs, base first
    expect(stackNumbers(20)).toEqual([10, 20]);
  });

  test("a second PR refresh within two minutes doesn't list the repository again", async () => {
    // Given Biff just refreshed one PR and its stack
    await services.prReads.refresh(repo, 20);
    await services.prReads.drain();
    // And someone then stacks a third PR on it
    github.open("example/project/30", { baseRef: "second", headRef: "third" });
    // When Biff refreshes the other PR in the stack
    await services.prReads.refresh(repo, 10);
    await services.prReads.drain();
    // Then the stack is still the one from the first list
    expect(stackNumbers(20)).toEqual([10, 20]);
  });

  test("the inbox doesn't list PRs saved for a stack", async () => {
    // Given Biff saved the stack's PRs
    await refresh(20);
    // When the inbox refreshes both tabs
    await services.inbox.refresh("authored");
    await services.inbox.refresh("requested");
    // Then neither tab lists them
    expect(services.inbox.list("authored").prs).toEqual([]);
    expect(services.inbox.list("requested").prs).toEqual([]);
  });

  test("a stack leaves out a PR after it merges", async () => {
    // Given a saved stack of three PRs
    github.open("example/project/30", { baseRef: "second", headRef: "third" });
    await refresh(20);
    // And the top PR then merges
    github.pr("example/project/30").state = "MERGED";
    // When a PR in the stack refreshes
    await refresh(20);
    // Then only the open PRs remain
    expect(stackNumbers(20)).toEqual([10, 20]);
  });

  test("a merged PR's answer omits the stack, so the page keeps the one it shows", async () => {
    // Given a saved stack whose bottom PR then merges
    await refresh(10);
    github.pr("example/project/10").state = "MERGED";
    // And GitHub retargets the other PR, as it does when someone deletes the merged branch
    github.pr("example/project/20").baseRef = "main";
    // When a PR in the stack refreshes
    await refresh(10);
    // Then the answer has no data. Null would tell the page that the PR isn't stacked.
    expect(services.prReads.stack(repo, 10).data).toBeUndefined();
  });

  test("a running refresh doesn't report a PR as unstacked", async () => {
    // Given Biff saved only the top PR, so its parent is unknown
    const list = github.hold("openPullRequests");
    await services.prReads.refresh(repo, 20);
    // When Biff reads its stack while GitHub is still answering
    const result = services.prReads.stack(repo, 20);
    list.release();
    // Then the answer says a refresh is running, without a result
    expect(result).toEqual({ sync: { updatedAt: null, refreshing: true } });
  });

  test("a failed refresh keeps the saved stack and reports the error", async () => {
    // Given a saved stack
    await refresh(20);
    // And GitHub then fails to list the repository's PRs
    github.fail("openPullRequests", "gh: HTTP 502");
    // When a PR in the stack refreshes
    await refresh(20);
    // Then the saved stack remains, with the error
    expect(stackNumbers(20)).toEqual([10, 20]);
    expect(services.prReads.stack(repo, 20).sync.error).toEqual("gh: HTTP 502");
  });

  test("a failed refresh doesn't report a PR as unstacked", async () => {
    // Given GitHub fails to list the repository's PRs
    github.fail("openPullRequests", "gh: HTTP 502");
    // When Biff saves only the top PR, so its parent is unknown
    await refresh(20);
    // Then the answer has the error, without a result
    expect(services.prReads.stack(repo, 20)).toEqual({
      sync: { updatedAt: null, refreshing: false, error: "gh: HTTP 502" },
    });
  });

  test("a PR that GitHub can't show doesn't stop the refresh", async () => {
    // Given a saved stack, whose bottom PR then disappears from GitHub
    await refresh(20);
    github.pullRequests.shift();
    // And a new PR is stacked on the other
    github.open("example/project/30", { baseRef: "second", headRef: "third" });
    // When a PR in the stack refreshes
    await refresh(20);
    // Then the new PR is in the stack
    expect(stackNumbers(20)!.at(-1)).toEqual(30);
  });

  /** Refresh the stack from GitHub, as the reader's Retry does, and wait for the result. */
  async function refresh(number: number): Promise<void> {
    services.prReads.stack(repo, number, true);
    await services.prReads.drain();
  }

  /** The PR numbers in the saved stack, base first. */
  function stackNumbers(number: number): number[] | undefined {
    return services.prReads.stack(repo, number).data?.pulls.map((pr) => pr.number);
  }
});
