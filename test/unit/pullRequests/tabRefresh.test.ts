import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Storage } from "../../../src/server/database/storage";
import { queryInboxQueue } from "../../../src/server/stores/inboxQueueStore";
import { queryTrackedPrsByCheck } from "../../../src/server/stores/inboxTrackedPrStore";
import { PullRequestSync } from "../../../src/server/pullRequests/pullRequestSync";
import { queryPullRequestRow } from "../../../src/server/stores/prStore";
import { FakeGitHub, idleThreadSync } from "../../fakes/FakeGitHub";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

describe("tabRefresh", () => {
  let storage: Storage;
  let github: FakeGitHub;
  let sync: PullRequestSync;
  let now: number;

  beforeEach(() => {
    storage = new Storage(":memory:");
    github = new FakeGitHub();
    now = Date.parse("2026-06-01T00:00:00Z");
    sync = new PullRequestSync(storage, github.login, github, idleThreadSync, () => now);
  });
  afterEach(async () => {
    await sync.stop();
    await storage.close();
  });

  it("refreshes both tabs on startup, without a browser", async () => {
    // Given a daemon that has never synced
    // When it starts
    sync.start();
    await sync.drain();
    // Then both tabs have a saved list
    expect(queryInboxQueue(storage.db, "authored")?.updated_at_ms).toEqual(now);
    expect(queryInboxQueue(storage.db, "requested")?.updated_at_ms).toEqual(now);
  });

  it("waits two minutes after a failed refresh before the next automatic one", async () => {
    // Given GitHub fails while the tabs refresh
    const outage = github.fail("searchPullRequests", "GitHub offline");
    sync.refreshStaleTabs();
    await sync.drain();
    // And GitHub recovers
    outage.stop();
    // When the browser polls a minute later
    now += minute;
    sync.refreshStaleTabs();
    await sync.drain();
    // Then the tab still shows the failure, because Biff hasn't refreshed it again
    expect(queryInboxQueue(storage.db, "authored")?.error).toEqual("GitHub offline");
  });

  it("refreshes a tab again once the wait after a failure ends", async () => {
    // Given GitHub failed while the tabs refreshed
    const outage = github.fail("searchPullRequests", "GitHub offline");
    sync.refreshStaleTabs();
    await sync.drain();
    // And GitHub recovers
    outage.stop();
    // When the browser polls two minutes later
    now += 2 * minute;
    sync.refreshStaleTabs();
    await sync.drain();
    // Then the failure clears
    expect(queryInboxQueue(storage.db, "authored")?.error).toBeNull();
  });

  it("leaves a recently merged PR alone for 30 minutes", async () => {
    // Given Biff read a PR just after it merged
    await trackMerged(now);
    // When the tab refreshes 29 minutes later
    now += 29 * minute;
    // Then it doesn't read the PR
    expect(await readsPr()).toEqual(false);
  });

  it("reads a recently merged PR again after 30 minutes", async () => {
    // Given Biff read a PR just after it merged
    await trackMerged(now);
    // When the tab refreshes 30 minutes later
    now += 30 * minute;
    // Then it reads the PR
    expect(await readsPr()).toEqual(true);
  });

  it("waits longer between reads of a PR that merged longer ago", async () => {
    // Given Biff read a PR 12 days after it merged, so the wait is about 12 hours
    await trackMerged(now - 12 * day);
    // When the tab refreshes 12 hours later
    now += 12 * hour;
    // Then it doesn't read the PR yet. The PR is now 12.5 days old, so the wait has grown to 12.5 hours
    expect(await readsPr()).toEqual(false);
  });

  it("reads an older merged PR again once its longer wait ends", async () => {
    // Given Biff read a PR 12 days after it merged
    await trackMerged(now - 12 * day);
    // When the tab refreshes 13 hours later, after a wait of about 12.5 hours
    now += 13 * hour;
    // Then it reads the PR
    expect(await readsPr()).toEqual(true);
  });

  it("reads a finished PR before its wait ends on Retry while viewing Archived", async () => {
    // Given Biff just read a PR that merged 12 days ago
    await trackMerged(now - 12 * day);
    // When the reader presses Retry while viewing Archived
    const read = await readsPr(true);
    // Then it reads the PR
    expect(read).toEqual(true);
  });

  it("skips a PR that finished over 90 days ago, even on Retry while viewing Archived", async () => {
    // Given a PR that merged 91 days ago
    await trackMerged(now - 91 * day);
    // When the reader presses Retry while viewing Archived
    const read = await readsPr(true);
    // Then it doesn't read the PR
    expect(read).toEqual(false);
  });

  it("reads an open PR on every refresh, however long ago it last changed", async () => {
    // Given an open PR that last changed a year ago
    // And the PR is missing from GitHub's search results
    github.open(alias, { discoverable: false }).summary.updatedAt = "2025-06-01T00:00:00Z";
    await sync.track("example/repo", 1);
    // When the tab refreshes two minutes later
    now += 2 * minute;
    // Then it reads the PR
    expect(await readsPr()).toEqual(true);
  });

  it("reads at most 25 finished PRs per refresh, and leaves the rest for later ones", async () => {
    // Given 31 PRs that merged a day ago. Biff read them two hours ago, so they're all due
    for (let number = 1; number <= 31; number++) await trackMerged(now - day, number);
    now += 2 * hour;
    // When the tab refreshes twice
    await sync.refreshTab("authored");
    const first = checkedNow();
    now += 2 * minute;
    await sync.refreshTab("authored");
    // Then the first refresh reads 25 PRs, and the second reads the other 6
    expect(first).toEqual(25);
    expect(checkedNow()).toEqual(6);
  });

  const alias = "example/repo/1";

  /** Add a My PRs PR to GitHub that merged at `mergedAt`, and have Biff read it now. */
  async function trackMerged(mergedAt: number, number = 1): Promise<void> {
    github.open(`example/repo/${number}`, {
      state: "MERGED",
      closedAt: new Date(mergedAt).toISOString(),
      discoverable: false,
      tab: "authored",
    });
    await sync.track("example/repo", number);
  }

  /** Refresh PR 1's tab, and return whether Biff read PR 1 from GitHub. */
  async function readsPr(includeArchived = false): Promise<boolean> {
    // Rename the PR on GitHub. Biff saves the new title only if the refresh reads the PR.
    github.pr(alias).summary.title = "Renamed on GitHub";
    await sync.refreshTab(github.pr(alias).tab, includeArchived);
    return queryPullRequestRow(storage.db, alias)?.title === "Renamed on GitHub";
  }

  /** Count the My PRs that Biff read at the test clock's current time, i.e. in the latest refresh. */
  function checkedNow(): number {
    return queryTrackedPrsByCheck(storage.db, "authored").filter((pr) => pr.checked_at_ms === now)
      .length;
  }
});
