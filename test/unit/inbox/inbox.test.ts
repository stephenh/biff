import { reviewIdFor } from "../../support/reviewIds";
import {
  markCommentsRead,
  commentReadsByAlias,
} from "../../../src/server/discussions/commentReads";
import { followUpHunk } from "../../../src/server/progress/followUps";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { Inbox } from "../../../src/server/inbox/inbox";
import { saveCommentReceipt } from "../../../src/server/pullRequests/conversationImport";
import { Storage } from "../../../src/server/database/storage";
import { inboxMatches, type PullRequestRead } from "../../../src/shared/inbox/inbox";
import type { Conversation } from "../../../src/shared/discussions/githubComments";
import type { PullRequestSummary } from "../../../src/shared/pullRequests/pullRequests";
import type { TrackedPullRequest } from "../../../src/shared/inbox/inbox";
import { createApi } from "../../../src/server/daemon/api";
import { apiClient } from "../../support/apiClient";
import { testServices } from "../../support/testServices";
import { FakeGitHub, type FakeActivity, type FakePullRequest } from "../../fakes/FakeGitHub";
import { identifyHunks } from "../../../src/shared/diffs/hunkIdentity";
import { parsePatch } from "../../../src/client/viewer/patches";
import { openInbox as openInboxOver } from "../../support/openInbox";

const day = 86_400_000;
const followUpPatch =
  "diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-before();\n+after();\n";
const flaggedHunk = {
  path: "file.ts",
  hash: "a".repeat(64),
  oldLine: 1,
  newLine: 1,
  duplicate: false,
};

describe("Inbox", () => {
  let directory: string;
  let inbox: Inbox;
  let storage: Storage;
  let now: number;
  let row: PullRequestSummary;
  let activity: FakeActivity;
  let source: FakeGitHub;
  let onGitHub: FakePullRequest;
  const id = "example/repo/1";

  /** Open the inbox with the current database and test clock. */
  function openInbox(github = source, viewer = "me"): Inbox {
    return openInboxOver(storage, viewer, github, () => now);
  }

  /** GitHub reports the PR merged at `closedAt`, and its queue searches no longer find it. */
  function merged(closedAt: number): FakeGitHub {
    onGitHub.state = "MERGED";
    onGitHub.closedAt = new Date(closedAt).toISOString();
    onGitHub.discoverable = false;
    return source;
  }

  beforeEach(async () => {
    directory = await mkdtemp("/tmp/opencode/biff-inbox-");
    now = 1_800_000_000_000;
    row = {
      number: 1,
      title: "A PR",
      url: "https://github.com/example/repo/pull/1",
      repository: { nameWithOwner: "example/repo" },
      author: { login: "author" },
      isDraft: false,
      updatedAt: "2026-10-18T00:00:00Z",
    };
    activity = {
      head: "a".repeat(40),
      reviewRequested: true,
      reviewDecision: "REVIEW_REQUIRED",
      checks: "Passing",
      events: [],
    };
    storage = new Storage(join(directory, "inbox.sqlite"));
    source = new FakeGitHub();
    // GitHub and the inbox share one clock, so a request after an archive is newer than it.
    source.now = () => now;
    onGitHub = source.add(row, activity);
    inbox = openInbox();
  });
  afterEach(async () => {
    await inbox.drain();
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  test("a sync that changes no PR keeps the list's version", async () => {
    // Given a synced list
    await inbox.refresh("requested");
    const before = inbox.list("requested").version;
    // When Biff syncs again later, and GitHub has no changes
    now += 180_000;
    await inbox.refresh("requested");
    // Then the browser can keep the list it has
    expect(inbox.list("requested").version).toEqual(before);
  });

  test("a change to one PR changes the list's version", async () => {
    // Given a synced list
    await inbox.refresh("requested");
    const before = inbox.list("requested").version;
    // When the reader snoozes one of its PRs
    inbox.act(id, { action: "snooze" });
    // Then the browser can tell that its list is out of date
    expect(inbox.list("requested").version).not.toEqual(before);
  });

  test("the list leaves out archived PRs when the reader's filter doesn't show them", async () => {
    // Given two PRs
    source.add({ ...row, number: 2 }, activity);
    await inbox.refresh("requested");
    // And the reader archived the first
    inbox.act(id, { action: "archive" });
    // When the browser reads the list without archived PRs
    const list = inbox.list("requested", false);
    // Then it has only the other PR
    expect(list.prs.map((pr) => pr.number)).toEqual([2]);
  });

  test("a browser with the current list gets no PRs", async () => {
    // Given a browser that read the synced list
    await inbox.refresh("requested");
    const api = apiClient(createApi({ ...testServices(storage, new FakeGitHub(), "me"), inbox }));
    const list = await api.inbox.list.query({ tab: "requested" });
    // When it polls with that list's version
    const answer = await api.inbox.list.query({ tab: "requested", version: list.version });
    // Then the answer has only the sync state
    expect(answer).toEqual({
      version: list.version,
      updatedAt: list.updatedAt,
      refreshing: false,
    });
  });

  test("a browser with an outdated list gets the PRs", async () => {
    // Given a browser that read the synced list
    await inbox.refresh("requested");
    const api = apiClient(createApi({ ...testServices(storage, new FakeGitHub(), "me"), inbox }));
    const list = await api.inbox.list.query({ tab: "requested" });
    // And the reader snoozed one of its PRs
    inbox.act(id, { action: "snooze" });
    // When the browser polls with its list's version
    const answer = await api.inbox.list.query({ tab: "requested", version: list.version });
    // Then the answer has the snoozed PR
    expect(answer).toMatchObject({ prs: [{ id, personal: { snoozeUntil: now + 86_400_000 } }] });
  });

  test("the list leaves out PRs that Biff archived automatically", async () => {
    // Given a PR that merged eight days ago
    await inbox.refresh("requested");
    inbox = openInbox(merged(now - 8 * day));
    // And Biff archived it when it learned of the merge
    await inbox.refresh("requested");
    // When the browser reads the list without archived PRs
    const list = inbox.list("requested", false);
    // Then the list is empty
    expect(list.prs).toEqual([]);
  });

  test("the list has an automatically archived PR that the reader restored", async () => {
    // Given a merged PR that Biff archived
    await inbox.refresh("requested");
    inbox = openInbox(merged(now - 8 * day));
    await inbox.refresh("requested");
    // And the reader restored it
    inbox.act(id, { action: "restore" });
    // When the browser reads the list without archived PRs
    const list = inbox.list("requested", false);
    // Then it has the restored PR
    expect(list.prs.map((pr) => pr.id)).toEqual([id]);
  });

  test("saved queues appear immediately after a restart while GitHub refreshes", async () => {
    // Given a persisted queue older than the refresh interval
    await inbox.refresh("authored");
    await inbox.drain();
    await storage.close();
    now += 180_000;
    const remote = Promise.withResolvers<PullRequestRead[]>();
    const reads = await source.searchPullRequests("authored");
    storage = new Storage(join(directory, "inbox.sqlite"));
    source.searchPullRequests = () => remote.promise;
    inbox = openInbox();

    // When the dashboard opens while GitHub is still responding
    const saved = inbox.list("authored");
    remote.resolve(reads);

    // Then the persisted title is already available
    expect(saved.prs.map((pr) => pr.title)).toEqual(["A PR"]);
  });

  test("manual archive survives new replies, new commits, and server restarts", async () => {
    // Given a manually archived PR
    await inbox.refresh("authored");
    inbox.act(id, { action: "archive" });

    // And new activity from another person
    activity.head = "b".repeat(40);
    activity.events.push({
      key: "inline:2",
      actor: "author",
      at: "2026-10-19T00:00:00Z",
      kind: "reply",
    });
    row.updatedAt = "2026-10-19T00:00:00Z";

    // When the queue refreshes and Biff restarts
    await inbox.refresh("authored");
    await inbox.drain();
    await storage.close();
    storage = new Storage(join(directory, "inbox.sqlite"));
    inbox = openInbox();
    const pr = inbox.list("authored").prs[0]!;

    // Then it remains in history and All, not active work
    expect(
      (["todo", "waiting", "snoozed", "archived", "all"] as const).filter((filter) =>
        inboxMatches(pr, filter, now),
      ),
    ).toEqual(["archived", "all"]);
  });

  test("snooze expires after one day", async () => {
    // Given a snoozed PR
    await inbox.refresh("authored");
    inbox.act(id, { action: "snooze" });

    // When a day has elapsed
    now += 86_400_001;

    // Then it returns to the active queue
    expect(inboxMatches(inbox.list("authored").prs[0]!, "all", now)).toEqual(true);
  });

  test("a new reply preserves the snooze deadline", async () => {
    // Given a snoozed PR
    await inbox.refresh("authored");
    inbox.act(id, { action: "snooze" });

    // When another person replies
    activity.events.push({
      key: "general:4",
      actor: "author",
      at: "2026-10-19T00:00:00Z",
      kind: "reply",
    });
    row.updatedAt = "2026-10-19T00:00:00Z";
    await inbox.refresh("authored");

    // Then it stays snoozed until the original deadline
    expect(inbox.list("authored").prs[0]!.personal.snoozeUntil).toEqual(now + 86_400_000);
  });

  test("a new commit does not wake a snoozed PR", async () => {
    // Given a PR explicitly snoozed until tomorrow
    await inbox.refresh("authored");
    inbox.act(id, { action: "snooze" });

    // When a new commit appears
    activity.head = "b".repeat(40);
    row.updatedAt = "2026-10-19T00:00:00Z";
    await inbox.refresh("authored");

    // Then it remains snoozed
    expect(inboxMatches(inbox.list("authored").prs[0]!, "snoozed", now)).toEqual(true);
  });

  test("new commits do not create unread messages", async () => {
    // Given a PR without unread discussion
    await inbox.refresh("authored");

    // When a newer head arrives
    activity.head = "b".repeat(40);
    row.updatedAt = "2026-10-19T00:00:00Z";
    await inbox.refresh("authored");

    // Then commit state is not confused with unread discussion
    expect(inbox.list("authored").prs[0]!.unreadThreads).toEqual(0);
  });

  test("new replies exclude the authenticated person's own comments", async () => {
    // Given an existing PR with its initial activity baseline
    await inbox.refresh("authored");

    // When both the reader and a teammate reply
    activity.events.push(
      { key: "inline:1", thread: "inline:1", actor: "me", at: "2026-10-19", kind: "reply" },
      { key: "inline:2", thread: "inline:1", actor: "author", at: "2026-10-19", kind: "reply" },
    );
    row.updatedAt = "2026-10-19T00:00:00Z";
    await inbox.refresh("authored");

    // Then only the teammate's reply needs attention
    expect(inbox.list("authored").prs[0]!.unreadThreads).toEqual(1);
  });

  test("opening the queue does not acknowledge new activity", async () => {
    // Given an unread PR
    activity.events = [
      { key: "inline:1", thread: "inline:1", actor: "me", at: "", kind: "reply" },
      { key: "inline:2", thread: "inline:1", actor: "author", at: "", kind: "reply" },
    ];
    await inbox.refresh("authored");

    // When its queue is read repeatedly
    inbox.list("authored");
    inbox.list("authored");

    // Then it remains unread
    expect(inbox.list("authored").prs[0]!.unreadThreads).toEqual(1);
  });

  test("undo restores an archived PR across both queues", async () => {
    // Given the same PR in both queues
    await inbox.refresh("authored");
    await inbox.refresh("requested");
    const receipt = inbox.act(id, { action: "archive" });

    // When the archive is undone by setting the state it answered with
    inbox.act(id, { action: "set", personal: receipt.previous });

    // Then the review-requested copy is restored too
    expect(inbox.list("requested").prs[0]!.personal.archived).toEqual(false);
  });

  test("GitHub failures preserve the last queue", async () => {
    // Given a persisted queue
    await inbox.refresh("authored");
    await inbox.drain();
    await storage.close();
    storage = new Storage(join(directory, "inbox.sqlite"));
    source.searchPullRequests = async () => {
      throw new Error("offline");
    };
    inbox = openInbox();

    // When GitHub cannot refresh it
    await inbox.refresh("authored");

    // Then the last saved PR remains available
    expect(inbox.list("authored").prs.map((pr) => pr.title)).toEqual(["A PR"]);
  });

  test("the public API persists Archive without removing the GitHub snapshot", async () => {
    // Given a populated inbox served by the local API
    await inbox.refresh("authored");
    const api = createApi({ ...testServices(storage, new FakeGitHub(), "me"), inbox });

    // When the browser archives the PR through its normal procedures
    await apiClient(api).inbox.triage.mutate({
      pr: { repo: "example/repo", number: 1 },
      change: { action: "archive" },
    });
    const list = await apiClient(api).inbox.list.query({ tab: "authored", archived: true });

    // Then the snapshot remains available for the Archived filter
    expect(list).toMatchObject({ prs: [{ id, title: "A PR", personal: { archived: true } }] });
  });

  test("read acknowledgments consume only the displayed discussion IDs", async () => {
    // Given two new replies after the initial snapshot
    activity.events.push({
      key: "inline:0",
      thread: "inline:0",
      actor: "me",
      at: "2026-10-18",
      kind: "reply",
    });
    await inbox.refresh("authored");
    activity.events.push(
      { key: "inline:1", thread: "inline:0", actor: "author", at: "2026-10-19", kind: "reply" },
      { key: "inline:2", thread: "inline:0", actor: "author", at: "2026-10-19", kind: "reply" },
    );
    row.updatedAt = "2026-10-19T00:00:00Z";
    await inbox.refresh("authored");

    // When only the first reply is read in its thread
    await markCommentsRead(storage, reviewIdFor(storage, id), ["github:1"]);

    // Then the second reply remains unread
    expect(inbox.list("authored").prs[0]!.unreadThreads).toEqual(1);
  });

  test("unrelated bot comments do not mark a read PR unread", async () => {
    // Given a read PR with a thread the viewer started
    activity.events.push({
      key: "inline:1",
      thread: "inline:1",
      actor: "me",
      at: "2026-10-18",
      kind: "reply",
    });
    await inbox.refresh("authored");

    // When bots post a top-level comment and a separate review thread
    activity.events.push(
      { key: "general:2", actor: "ci[bot]", at: "2026-10-19", kind: "reply" },
      {
        key: "inline:3",
        thread: "inline:3",
        actor: "review[bot]",
        at: "2026-10-19",
        kind: "reply",
      },
    );
    await inbox.refresh("authored");

    // Then unrelated comments produce neither a reply badge nor unread activity
    expect(inbox.list("authored").prs[0]).toMatchObject({ unreadThreads: 0 });
  });

  test("replies in other people's threads do not count without viewer participation", async () => {
    // Given another person's thread on a read PR
    activity.events.push({
      key: "inline:1",
      thread: "inline:1",
      actor: "reviewer",
      at: "2026-10-18",
      kind: "reply",
    });
    await inbox.refresh("authored");

    // When the author replies to that reviewer
    activity.events.push({
      key: "inline:2",
      thread: "inline:1",
      actor: "author",
      at: "2026-10-19",
      kind: "reply",
    });
    await inbox.refresh("authored");

    // Then the reply does not need the viewer's attention
    expect(inbox.list("authored").prs[0]!.unreadThreads).toEqual(0);
  });

  test("replies count in threads the viewer joined without starting", async () => {
    // Given a thread started by a reviewer and joined by the viewer
    activity.events.push(
      { key: "inline:1", thread: "inline:1", actor: "reviewer", at: "2026-10-18", kind: "reply" },
      { key: "inline:2", thread: "inline:1", actor: "me", at: "2026-10-18", kind: "reply" },
    );
    await inbox.refresh("authored");

    // When the author replies after the baseline was read, which moves the PR's updatedAt
    activity.events.push({
      key: "inline:3",
      thread: "inline:1",
      actor: "author",
      at: "2026-10-19",
      kind: "reply",
    });
    row.updatedAt = "2026-10-19T00:00:00Z";
    await inbox.refresh("authored");

    // Then participation in the saved discussion qualifies the reply
    expect(inbox.list("authored").prs[0]!.unreadThreads).toEqual(1);
  });

  test("an existing review queue survives cleared requests and a restart", async () => {
    // Given a persisted requested PR
    await inbox.refresh("requested");
    // And an unrelated cached PR that was never in this review queue
    storage.db
      .query(`INSERT INTO prs (id, number, title, url, repository, author, is_draft, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        "example/repo/2",
        2,
        row.title,
        row.url,
        row.repository.nameWithOwner,
        row.author.login,
        Number(row.isDraft),
        row.updatedAt,
      );
    await storage.close();
    // And GitHub no longer requests this review after the user comments
    storage = new Storage(join(directory, "inbox.sqlite"));
    onGitHub.discoverable = false;
    inbox = openInbox();

    // When the reopened inbox refreshes
    await inbox.refresh("requested");

    // Then the known open review remains in the queue
    expect(inbox.list("requested").prs.map((pr) => pr.id)).toEqual([id]);
  });

  test.each(["CLOSED", "MERGED"] as const)(
    "read %s reviews archive seven days after closure",
    async (state) => {
      // Given a read PR that previously requested review
      await inbox.refresh("requested");
      // And GitHub confirms it closed seven days ago, not just when Biff noticed it
      onGitHub.state = state;
      onGitHub.closedAt = new Date(now - 7 * day).toISOString();
      inbox = openInbox();

      // When refreshing the queue
      await inbox.refresh("requested");

      // Then it moves to locally searchable history instead of disappearing
      expect(
        inbox
          .list("requested")
          .prs.filter((pr) => inboxMatches(pr, "archived", now))
          .map((pr) => pr.id),
      ).toEqual([id]);
    },
  );

  test("failed status checks preserve remembered reviews", async () => {
    // Given a requested PR that disappears from search
    await inbox.refresh("requested");
    // And GitHub cannot establish its current state
    onGitHub.discoverable = false;
    source.trackedPullRequests = async () => {
      throw new Error("GitHub unavailable");
    };
    inbox = openInbox();

    // When refreshing the queue fails
    await inbox.refresh("requested");

    // Then its last saved entry is retained for retry
    expect(inbox.list("requested").prs.map((pr) => pr.id)).toEqual([id]);
  });

  test("retained reviews preserve personal archive and snooze choices", async () => {
    // Given an archived and snoozed review
    await inbox.refresh("requested");
    inbox.act(id, { action: "archive" });
    inbox.act(id, { action: "snooze" });
    // And the PR remains open after its review request clears
    onGitHub.discoverable = false;
    inbox = openInbox();

    // When the remembered review is refreshed
    await inbox.refresh("requested");

    // Then refresh does not reset the user's queue choices
    expect(inbox.list("requested").prs[0].personal).toMatchObject({
      archived: true,
      snoozeUntil: now + 86_400_000,
    });
  });

  test("a manually submitted URL recovers an open PR absent from discovery", async () => {
    // Given an open PR that has never appeared in any saved queue
    onGitHub.discoverable = false;
    inbox = openInbox();
    const api = createApi({ ...testServices(storage, new FakeGitHub(), "me"), inbox });

    // When the URL box registers it before opening the review
    await apiClient(api).inbox.track.mutate({ pr: { repo: "example/repo", number: 1 } });
    await inbox.refresh("requested");

    // Then the recovered review survives the next discovery search
    expect(inbox.list("requested").prs.map((pr) => pr.id)).toEqual([id]);
  });

  test("manual recovery during a refresh is not overwritten by the older snapshot", async () => {
    // Given a remembered review whose status check is in flight
    await inbox.refresh("requested");
    const started = Promise.withResolvers<void>();
    const remote = Promise.withResolvers<TrackedPullRequest[]>();
    onGitHub.discoverable = false;
    source.add({ ...row, number: 2 }, activity, { discoverable: false });
    const lookUp = source.trackedPullRequests.bind(source);
    const tracked = await lookUp([id]);
    source.trackedPullRequests = async (ids) => {
      if (ids[0] !== id) return lookUp(ids);
      started.resolve();
      return remote.promise;
    };
    inbox = openInbox();
    const refresh = inbox.refresh("requested");
    await started.promise;

    // When another PR is manually recovered before that status check finishes
    await inbox.track("example/repo", 2);
    remote.resolve(tracked);
    await refresh;

    // Then the older refresh preserves both memberships
    expect(
      inbox
        .list("requested")
        .prs.map((pr) => pr.id)
        .sort(),
    ).toEqual([id, "example/repo/2"]);
  });

  test("a full discovery page does not evict a remembered review", async () => {
    // Given an old review that no longer appears in discovery
    await inbox.refresh("requested");
    // And a full page of newly requested reviews
    onGitHub.discoverable = false;
    for (let index = 0; index < 100; index++) source.add({ ...row, number: index + 2 }, activity);
    inbox = openInbox();

    // When discovery and remembered reviews are combined
    await inbox.refresh("requested");

    // Then all 101 reviews remain available
    expect(inbox.list("requested").prs).toHaveLength(101);
  });

  test("a recently merged read PR remains active for seven days", async () => {
    // Given a read PR merged six days ago
    await inbox.refresh("requested");
    inbox = openInbox(merged(now - 6 * day));

    // When checking its status
    await inbox.refresh("requested");

    // Then it remains in the active inbox with its merged status
    expect(inbox.list("requested").prs[0]).toMatchObject({
      id,
      state: "MERGED",
      autoArchivedAt: undefined,
    });
  });

  test("unread replies hunk automatic archival beyond seven days", async () => {
    // Given a read PR merged eight days ago
    await inbox.refresh("requested");
    inbox = openInbox(merged(now - 8 * day));
    // And a reply arrives in a thread I started, which moves the PR's updatedAt
    activity.events.push(
      { key: "inline:1", thread: "inline:1", actor: "me", at: "", kind: "reply" },
      { key: "inline:2", thread: "inline:1", actor: "author", at: "", kind: "reply" },
    );
    row.updatedAt = "2026-10-19T00:00:00Z";

    // When fetching current discussion activity
    await inbox.refresh("requested");

    // Then the newly unread PR stays active beyond the ordinary seven-day window
    expect(inbox.list("requested").prs.filter((pr) => inboxMatches(pr, "todo", now))).toMatchObject(
      [{ id, unreadThreads: 1 }],
    );
  });

  test("unread replies never time out into archival", async () => {
    // Given an unread reply on a PR merged ninety days ago
    activity.events = [
      { key: "inline:1", thread: "inline:1", actor: "me", at: "", kind: "reply" },
      { key: "inline:2", thread: "inline:1", actor: "author", at: "", kind: "reply" },
    ];
    await inbox.refresh("requested");
    inbox = openInbox(merged(now - 90 * day));

    // When checking archival eligibility
    await inbox.refresh("requested");

    // Then unread discussion keeps it in Todo instead of timing out
    expect(
      inbox
        .list("requested")
        .prs.filter((pr) => inboxMatches(pr, "todo", now))
        .map((pr) => pr.id),
    ).toEqual([id]);
  });

  test("explicit follow-ups keep old merged reviews active indefinitely", async () => {
    // Given a ninety-day-old merged PR with a deliberate follow-up on a hunk in its diff
    onGitHub.patch = followUpPatch;
    await inbox.refresh("requested");
    const [hunk] = await identifyHunks(parsePatch(followUpPatch));
    await followUpHunk(storage, reviewIdFor(storage, id), "pr", hunk, activity.head, true);
    inbox = openInbox(merged(now - 90 * day));

    // When the retention policy runs
    await inbox.refresh("requested");

    // Then the follow-up remains in the active queue
    expect(inbox.list("requested").prs.filter((pr) => inboxMatches(pr, "todo", now))).toMatchObject(
      [{ id, followUpCount: 1 }],
    );
  });

  test("clearing the last follow-up allows an old merged review to archive", async () => {
    // Given an old merged PR retained by a follow-up
    await inbox.refresh("requested");
    await followUpHunk(storage, reviewIdFor(storage, id), "pr", flaggedHunk, "head", true);
    inbox = openInbox(merged(now - 90 * day));
    await inbox.refresh("requested");

    // When the user clears that follow-up and the queue refreshes
    await followUpHunk(storage, reviewIdFor(storage, id), "pr", flaggedHunk, "head", false);
    await inbox.refresh("requested");

    // Then the completed work moves to Archived
    expect(
      inbox
        .list("requested")
        .prs.filter((pr) => inboxMatches(pr, "archived", now))
        .map((pr) => pr.id),
    ).toEqual([id]);
  });

  test("opening a manual URL does not restore an old merged PR", async () => {
    // Given a PR merged a month ago, absent from all queues
    inbox = openInbox(merged(now - 30 * day));

    // When it is manually opened and refreshed six days later
    await inbox.track("example/repo", 1);
    now += 6 * day;
    await inbox.refresh("requested");

    // Then reading history does not undo automatic archival
    expect(
      inbox
        .list("requested")
        .prs.filter((pr) => inboxMatches(pr, "archived", now))
        .map((pr) => pr.id),
    ).toEqual([id]);
  });

  test("explicit Restore grants seven days without extending on navigation", async () => {
    // Given an archived month-old review
    await inbox.refresh("requested");
    inbox = openInbox(merged(now - 30 * day));
    await inbox.refresh("requested");
    // And the user explicitly restores it from history
    inbox.act(id, { action: "restore" });
    now += 6 * day;
    await inbox.refresh("requested");

    // When a reload occurs, followed by another two days
    await inbox.track("example/repo", 1);
    now += 2 * day;
    await inbox.refresh("requested");

    // Then reloading an active review has not extended its recovery window
    expect(
      inbox
        .list("requested")
        .prs.filter((pr) => inboxMatches(pr, "archived", now))
        .map((pr) => pr.id),
    ).toEqual([id]);
  });

  test("ordinary refreshes leave manually archived GitHub snapshots untouched", async () => {
    // Given a PR already archived by the retention policy
    await inbox.refresh("requested");
    inbox = openInbox(merged(now - 30 * day));
    await inbox.refresh("requested");
    inbox.act(id, { action: "archive" });
    // And a remote title change after archival
    row.title = "Changed remotely";

    // When normal queue polling continues
    now += day;
    await inbox.refresh("requested");

    // Then the archived snapshot was not fetched in the background
    expect(inbox.list("requested").prs[0].title).toBe("A PR");
  });

  test("explicit history refresh updates archived snapshots", async () => {
    // Given an archived PR whose remote title has changed
    await inbox.refresh("requested");
    inbox = openInbox(merged(now - 30 * day));
    await inbox.refresh("requested");
    // And the new remote title
    row.title = "Changed remotely";

    // When the reader explicitly refreshes history
    await inbox.refresh("requested", true);

    // Then the archived record receives the fresh GitHub data
    expect(inbox.list("requested").prs[0].title).toBe("Changed remotely");
  });

  test("archived records remain searchable after a year and a restart", async () => {
    // Given an archived PR in durable storage
    await inbox.refresh("requested");
    inbox = openInbox(merged(now - 30 * day));
    await inbox.refresh("requested");
    await inbox.drain();
    await storage.close();

    // When Biff restarts more than a year later
    now += 366 * day;
    storage = new Storage(join(directory, "inbox.sqlite"));
    inbox = openInbox();

    // Then history is retained without returning it to the active queue
    expect(
      inbox
        .list("requested")
        .prs.filter((pr) => inboxMatches(pr, "archived", now))
        .map((pr) => pr.title),
    ).toEqual(["A PR"]);
  });

  test("discussion failures cannot archive a potentially unread closed review", async () => {
    // Given an old, read review whose latest discussion cannot be loaded
    await inbox.refresh("requested");
    row.updatedAt = "2026-10-19T00:00:00Z";
    merged(now - 30 * day).conversation = async () => {
      throw new Error("offline");
    };
    inbox = openInbox();

    // When the metadata refresh succeeds but discussion refresh fails
    await inbox.refresh("requested");

    // Then Biff preserves active visibility until unread state can be established
    expect(inbox.list("requested").prs[0].autoArchivedAt).toEqual(undefined);
  });

  test("a new local follow-up reactivates an already archived PR", async () => {
    // Given an archived review linked to local work
    await inbox.refresh("requested");
    inbox = openInbox(merged(now - 30 * day));
    await inbox.refresh("requested");

    // When a follow-up is added without opening the PR page
    await followUpHunk(storage, reviewIdFor(storage, id), "pr", flaggedHunk, "head", true);

    // Then local queue polling restores its active follow-up visibility
    expect(
      inbox
        .list("requested")
        .prs.filter((pr) => inboxMatches(pr, "todo", now))
        .map((pr) => pr.id),
    ).toEqual([id]);
  });

  test("own PRs count conversations rather than individual comments", async () => {
    // Given two messages in an inline thread and one general conversation on my PR
    row.author.login = "me";
    activity.events = [
      { key: "inline:1", thread: "inline:1", actor: "reviewer", at: "", kind: "reply" },
      { key: "inline:2", thread: "inline:1", actor: "reviewer", at: "", kind: "reply" },
      { key: "general:3", thread: "general", actor: "reviewer", at: "", kind: "reply" },
      { key: "review:4", actor: "reviewer", at: "", kind: "review", hasBody: false },
    ];

    // When the dashboard discovers the PR
    await inbox.refresh("authored");

    // Then approvals without text add no conversation to read
    expect(inbox.list("authored").prs[0]!.unreadThreads).toEqual(2);
  });

  test("counts each general comment as its own thread, as the PR page does", async () => {
    // Given my PR with two general comments from a teammate
    row.author.login = "me";
    activity.events = [
      { key: "general:1", thread: "general", actor: "reviewer", at: "", kind: "reply" },
      { key: "general:2", thread: "general", actor: "reviewer", at: "", kind: "reply" },
    ];
    // When the inbox syncs the PR
    await inbox.refresh("authored");
    // Then both comments count
    expect(inbox.list("authored").prs[0]!.unreadThreads).toEqual(2);
  });

  test("thread acknowledgements through the public API update the dashboard", async () => {
    // Given my PR with one unread thread
    row.author.login = "me";
    activity.events = [
      { key: "inline:1", thread: "inline:1", actor: "reviewer", at: "", kind: "reply" },
    ];
    await inbox.refresh("authored");
    const api = createApi({ ...testServices(storage, new FakeGitHub(), "me"), inbox });

    // When the reader acknowledges its exact displayed message
    await apiClient(api).review.saveCommentReads.mutate({
      review: { repo: "example/repo", number: 1 },
      keys: ["github:1"],
    });

    // Then the dashboard uses that same persisted receipt immediately
    expect(inbox.list("authored").prs[0]!.unreadThreads).toEqual(0);
  });

  test("a reply arriving after acknowledgement reopens only its conversation", async () => {
    // Given an acknowledged thread I participated in on someone else's PR
    activity.events = [
      { key: "inline:1", thread: "inline:1", actor: "me", at: "", kind: "reply" },
      { key: "inline:2", thread: "inline:1", actor: "author", at: "", kind: "reply" },
      { key: "inline:3", thread: "inline:3", actor: "other", at: "", kind: "reply" },
    ];
    await inbox.refresh("requested");
    await markCommentsRead(storage, reviewIdFor(storage, id), ["github:2"]);

    // When another reply arrives in my thread, which moves the PR's updatedAt
    activity.events.push({
      key: "inline:4",
      thread: "inline:1",
      actor: "author",
      at: "",
      kind: "reply",
    });
    row.updatedAt = "2026-10-19T00:00:00Z";
    await inbox.refresh("requested");

    // Then the unrelated thread does not contribute to my queue
    expect(inbox.list("requested").prs[0]!.unreadThreads).toEqual(1);
  });

  test("a review request stays Todo after its last reply is read", async () => {
    // Given a requested review with one reply to my thread
    activity.events = [
      { key: "inline:1", thread: "inline:1", actor: "me", at: "", kind: "reply" },
      { key: "inline:2", thread: "inline:1", actor: "author", at: "", kind: "reply" },
    ];
    await inbox.refresh("requested");

    // When I read that reply
    await markCommentsRead(storage, reviewIdFor(storage, id), ["github:2"]);

    // Then the review request alone keeps it in Todo
    expect(inboxMatches(inbox.list("requested").prs[0], "todo", now)).toEqual(true);
  });

  test("clearing a review request leaves a read PR only in All", async () => {
    // Given a tracked requested review
    await inbox.refresh("requested");
    // And GitHub no longer requests my review
    activity.reviewRequested = false;
    onGitHub.discoverable = false;
    inbox = openInbox();

    // When the retained PR refreshes
    await inbox.refresh("requested");

    // Then read history is kept without being treated as outstanding work
    expect(
      (["todo", "waiting", "archived", "all"] as const).filter((filter) =>
        inboxMatches(inbox.list("requested").prs[0], filter, now),
      ),
    ).toEqual(["all"]);
  });

  test("a follow-up retains a PR after its review request clears", async () => {
    // Given a requested review that the inbox has seen
    await inbox.refresh("requested");
    // And GitHub no longer requests it
    activity.reviewRequested = false;
    await inbox.refresh("requested");

    // When I flag a follow-up
    await followUpHunk(storage, reviewIdFor(storage, id), "pr", flaggedHunk, "head", true);

    // Then the remembered work belongs in Todo
    expect(inboxMatches(inbox.list("requested").prs[0], "todo", now)).toEqual(true);
  });

  test("my approval archives a completed PR immediately", async () => {
    // Given my approval on a PR that just merged without outstanding discussion
    activity.approvers = ["me"];
    await inbox.refresh("requested");
    // And my approval removed my review request, as it does on GitHub
    activity.reviewRequested = false;
    await inbox.refresh("requested");
    inbox = openInbox(merged(now));

    // When its merged status refreshes
    await inbox.refresh("requested");

    // Then approval skips the seven-day wait
    expect(inboxMatches(inbox.list("requested").prs[0], "archived", now)).toEqual(true);
  });

  test("another reviewer's approval does not skip my seven-day wait", async () => {
    // Given someone else's approval on a newly merged PR
    activity.approvers = ["someone-else"];
    await inbox.refresh("requested");
    inbox = openInbox(merged(now));

    // When its merged status refreshes
    await inbox.refresh("requested");

    // Then it has not automatically archived
    expect(inboxMatches(inbox.list("requested").prs[0], "archived", now)).toEqual(false);
  });

  test("approval never auto-archives an open PR", async () => {
    // Given my approved but still open PR
    activity.approvers = ["me"];

    // When it refreshes
    await inbox.refresh("requested");

    // Then it remains outside Archived
    expect(inboxMatches(inbox.list("requested").prs[0], "archived", now)).toEqual(false);
  });

  test("reading the last reply allows immediate archival of my approved merged PR", async () => {
    // Given my approved merged PR retained by one unread reply
    activity.approvers = ["me"];
    activity.events = [
      { key: "inline:1", thread: "inline:1", actor: "me", at: "", kind: "reply" },
      { key: "inline:2", thread: "inline:1", actor: "author", at: "", kind: "reply" },
    ];
    await inbox.refresh("requested");
    // And my approval removed my review request, as it does on GitHub
    activity.reviewRequested = false;
    await inbox.refresh("requested");
    inbox = openInbox(merged(now));
    await inbox.refresh("requested");

    // When I explicitly read the reply without another GitHub refresh
    await markCommentsRead(storage, reviewIdFor(storage, id), ["github:2"]);

    // Then local polling moves the completed PR to Archived
    expect(inboxMatches(inbox.list("requested").prs[0], "archived", now)).toEqual(true);
  });

  test("a new reply reactivates an automatically archived PR", async () => {
    // Given an automatically archived PR containing my comment
    activity.approvers = ["me"];
    activity.events = [{ key: "inline:1", thread: "inline:1", actor: "me", at: "", kind: "reply" }];
    await inbox.refresh("requested");
    inbox = openInbox(merged(now - 30 * day));
    await inbox.refresh("requested");
    // And a later reply to my comment
    activity.events.push({
      key: "inline:2",
      thread: "inline:1",
      actor: "author",
      at: "",
      kind: "reply",
    });
    row.updatedAt = new Date(now).toISOString();

    // When normal polling refreshes automatically archived history
    await inbox.refresh("requested");

    // Then the reply brings it back to Todo
    expect(inboxMatches(inbox.list("requested").prs[0], "todo", now)).toEqual(true);
  });

  test("manual archive overrides a local follow-up", async () => {
    // Given a manually archived PR
    await inbox.refresh("requested");
    inbox.act(id, { action: "archive" });

    // When a follow-up is added from linked local work
    await followUpHunk(storage, reviewIdFor(storage, id), "pr", flaggedHunk, "head", true);

    // Then manual intent still hides it from Todo
    expect(inboxMatches(inbox.list("requested").prs[0], "todo", now)).toEqual(false);
  });

  test("closure metadata cannot archive a PR before its new discussion arrives", async () => {
    // Given my approved open PR with no previously unread messages
    activity.approvers = ["me"];
    await inbox.refresh("requested");
    // And closure metadata arrives before a held discussion refresh
    const held = Promise.withResolvers<Conversation>();
    const started = Promise.withResolvers<void>();
    const conversation = await source.conversation("example/repo", 1);
    row.updatedAt = new Date(now).toISOString();
    merged(now).conversation = () => {
      started.resolve();
      return held.promise;
    };
    inbox = openInbox();
    const refresh = inbox.refresh("requested");
    await started.promise;

    // When local polling runs while GitHub discussion is still loading
    const snapshot = inbox.list("requested");
    held.resolve(conversation);
    await refresh;

    // Then the in-flight snapshot does not prematurely archive completed work
    expect(snapshot.prs[0].autoArchivedAt).toEqual(undefined);
  });
  for (const [event, state, approvers] of [
    ["COMMENT", "COMMENTED", ["other", "me"]],
    ["APPROVE", "APPROVED", ["other", "me"]],
    ["REQUEST_CHANGES", "CHANGES_REQUESTED", ["other"]],
  ] as const) {
    test(`${event} updates the saved inbox immediately after GitHub accepts it`, async () => {
      // Given a saved review request and a held GitHub submission
      activity.approvers = ["other", "me"];
      await inbox.refresh("requested");
      const held = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      source.login = "me";
      const submit = source.submitReview.bind(source);
      source.submitReview = async (...args) => {
        started.resolve();
        await held.promise;
        return submit(...args);
      };
      const api = createApi({ ...testServices(storage, source, "me"), inbox });
      const response = apiClient(api, "http://localhost").pr.submitReview.mutate({
        pr: { repo: "example/repo", number: 1 },
        event,
        commitId: activity.head,
        body: "My review",
        comments: [],
      });
      await started.promise;
      const before = inbox.act(id, {
        action: "set",
        personal: { archived: false, restoredUntil: 0, snoozeUntil: 0 },
      }).item;

      // When GitHub acknowledges the review a second later
      now += 1000;
      held.resolve();
      const result = await response;

      // Then the saved inbox changes only after GitHub accepts the review, without an inbox refresh
      expect(before?.needsReview).toEqual(true);
      expect(result.state).toEqual(state);
      expect(inbox.act(id, { action: "set", personal: before!.personal }).item).toMatchObject({
        needsReview: false,
        status: { reviewRequested: false, approvers: [...approvers].sort() },
      });
    });
  }

  test("a failed review leaves the saved request intact", async () => {
    // Given a saved review request and a GitHub rejection
    await inbox.refresh("requested");
    source.submitReview = async () => {
      throw new Error("Review rejected");
    };
    const api = createApi({ ...testServices(storage, source, "me"), inbox });

    // When the user submits an approval
    await apiClient(api, "http://localhost")
      .pr.submitReview.mutate({
        pr: { repo: "example/repo", number: 1 },
        event: "APPROVE",
        commitId: activity.head,
        body: "",
        comments: [],
      })
      .catch(() => undefined);

    // Then local review state is unchanged
    expect(inbox.list("requested").prs[0].status).toEqual({
      head: activity.head,
      state: "OPEN",
      reviewDecision: activity.reviewDecision,
      checks: activity.checks,
      reviewRequested: true,
      approvers: [],
      changeRequesters: [],
      viewerHasApproved: false,
      viewerRequestedChanges: false,
      viewerReReviewRequested: false,
    });
  });

  test("an in-flight refresh cannot undo an acknowledged review", async () => {
    // Given a stored PR and a held conversation refresh, which reads no review from me
    await inbox.refresh("requested");
    row.updatedAt = new Date(now).toISOString();
    const held = heldConversation();
    const refresh = inbox.refresh("requested");
    await held.started;

    // When approval succeeds before the old refresh finishes
    inbox.recordReview(id, {
      id: 42,
      user: { login: "me" },
      body: "",
      html_url: `${row.url}#pullrequestreview-42`,
      state: "APPROVED",
      submitted_at: new Date(now + 1000).toISOString(),
    });
    held.release();
    await refresh;

    // Then the published approval survives the stale snapshot
    expect(inbox.list("requested").prs[0]).toMatchObject({
      needsReview: false,
      status: { approvers: ["me"] },
    });
  });
  test("dashboard refresh persists bot read receipts", async () => {
    // Given automated messages and human feedback on my PR
    inbox = openInbox(source, "author");
    activity.events = [
      { key: "general:1", thread: "general", actor: "linear-code[bot]", at: "", kind: "reply" },
      { key: "inline:2", thread: "inline:2", actor: "homebound-team-bot", at: "", kind: "reply" },
      { key: "general:3", thread: "general", actor: "reviewer", at: "", kind: "reply" },
    ];

    // When the dashboard refreshes without opening a conversation
    await inbox.refresh("authored");
    await inbox.drain();

    // Then the backend has acknowledged only the automated messages
    expect(commentReadsByAlias(storage, id)).toEqual(["general:1", "github:2"]);
  });
  test("summary refreshes persist typed fields without losing cached activity on a fetch failure", async () => {
    // Given a cached PR and activity snapshot
    await inbox.refresh("authored");
    // And changed summary fields with an unavailable activity endpoint
    row = {
      ...row,
      title: "Updated title",
      author: { login: "new-author" },
      isDraft: true,
      createdAt: "2026-10-17T00:00:00Z",
      updatedAt: "2026-10-26T00:00:00Z",
    };
    onGitHub.summary = row;
    source.conversation = async () => {
      throw new Error("offline");
    };
    inbox = openInbox();

    // When the summary refreshes and the server restarts
    await inbox.refresh("authored");
    await inbox.drain();
    await storage.close();
    storage = new Storage(join(directory, "inbox.sqlite"));
    inbox = openInbox();

    // Then the new summary and the saved status are both available through the inbox API
    expect(inbox.list("authored").prs[0]).toMatchObject({
      ...row,
      status: { head: activity.head, checks: activity.checks },
      refreshError: "offline",
    });
  });
  test("cached unread activity uses the current server identity after a restart", async () => {
    // Given a cached conversation involving the old account and another author
    activity.events = [
      { key: "inline:1", thread: "inline:1", actor: "me", at: "", kind: "reply" },
      { key: "inline:2", thread: "inline:1", actor: "author", at: "", kind: "reply" },
    ];
    await inbox.refresh("requested");
    await inbox.drain();

    // When a new server identity reads that cache without participating in the conversation
    await storage.close();
    storage = new Storage(join(directory, "inbox.sqlite"));
    inbox = openInbox(source, "different-account");
    const pr = inbox.list("requested").prs[0];

    // Then the old account's participation does not create unread replies for the new account
    expect(pr.unreadThreads).toEqual(0);
  });

  test("publication receipts recognize the server identity regardless of login casing", async () => {
    // Given a cached request and an authenticated login with different capitalization
    await inbox.refresh("requested");
    inbox = openInbox(source, "ME");

    // When the authenticated user publishes an approval
    inbox.recordReview(id, {
      id: 99,
      user: { login: "me" },
      body: "",
      html_url: `${row.url}#pullrequestreview-99`,
      state: "APPROVED",
      submitted_at: new Date(now + 1000).toISOString(),
    });

    // Then the receipt clears the user's review request
    expect(inbox.list("requested").prs[0].needsReview).toEqual(false);
  });

  test("cached queue approvals identify the viewer regardless of login casing", async () => {
    // Given my approval is saved while other required reviews remain pending
    activity.approvers = ["Me", "other"];
    await inbox.refresh("requested");

    // When the queue is projected from its saved activity
    const pr = inbox.list("requested").prs[0];

    // Then the list can distinguish my approval from other approvals
    expect(pr.status?.viewerHasApproved).toEqual(true);
  });

  test("cached approval flags are derived for the current server account", async () => {
    // Given a cache with the previous account's approval
    activity.approvers = ["me"];
    await inbox.refresh("requested");
    await inbox.drain();

    // When a different account reads the same saved queue
    inbox = openInbox(source, "different-account");
    const pr = inbox.list("requested").prs[0];

    // Then the previous account's approval is not presented as personal approval
    expect(pr.status?.viewerHasApproved).toEqual(false);
  });

  test("an acknowledged approval immediately becomes personal approval in the list", async () => {
    // Given only another reviewer's saved approval
    activity.approvers = ["other"];
    await inbox.refresh("requested");

    // When GitHub acknowledges my approval
    inbox.recordReview(id, {
      id: 99,
      user: { login: "me" },
      body: "",
      html_url: `${row.url}#pullrequestreview-99`,
      state: "APPROVED",
    });

    // Then the next local snapshot uses my full-green approval state
    expect(inbox.list("requested").prs[0].status?.viewerHasApproved).toEqual(true);
  });

  test("the full-state save used by the UI clears my GitHub request before acknowledging Archive", async () => {
    // Given an outstanding request served through the normal inbox API
    await inbox.refresh("requested");
    const api = createApi({ ...testServices(storage, new FakeGitHub(), "me"), inbox });

    // When the browser saves its optimistic archived state
    const receipt = await apiClient(api, "http://localhost").inbox.triage.mutate({
      pr: { repo: "example/repo", number: 1 },
      change: { action: "set", personal: { archived: true, restoredUntil: 0, snoozeUntil: 0 } },
    });

    // Then the receipt confirms both the archive and the cleared review request
    expect(receipt).toMatchObject({
      item: {
        personal: { archived: true },
        needsReview: false,
        status: { reviewRequested: false },
      },
    });
  });

  test("a removed review request remains in archived history after disappearing from discovery", async () => {
    // Given a requested PR whose search membership follows its outstanding request
    inbox = openInbox();
    await inbox.refresh("requested");

    // When archiving clears the request and discovery refreshes
    await inbox.save(id, { action: "archive" });
    await inbox.refresh("requested");

    // Then Biff retains the review in its archive
    expect(
      inbox
        .list("requested")
        .prs.filter((pr) => inboxMatches(pr, "archived", now))
        .map((pr) => pr.id),
    ).toEqual([id]);
  });

  test("a new review request unarchives the PR even without an intervening absent-request refresh", async () => {
    // Given an archived and snoozed PR after successful reviewer removal
    inbox = openInbox();
    await inbox.refresh("requested");
    await inbox.save(id, { action: "snooze" });
    await inbox.save(id, { action: "archive" });

    // When its author requests my review again a minute later, before the next poll
    now += 60_000;
    activity.reviewRequested = true;
    await inbox.refresh("requested");

    // Then the fresh request returns to active work instead of remaining snoozed or archived
    expect(inbox.list("requested").prs[0]).toMatchObject({
      personal: { archived: false, snoozeUntil: 0 },
      needsReview: true,
    });
  });

  test("a review re-request unarchives after a server restart", async () => {
    // Given a durable archive with an acknowledged absent GitHub request
    inbox = openInbox();
    await inbox.refresh("requested");
    await inbox.save(id, { action: "archive" });
    await inbox.drain();
    await storage.close();
    // And a new review request a minute later, while Biff is stopped
    now += 60_000;
    activity.reviewRequested = true;
    storage = new Storage(join(directory, "inbox.sqlite"));
    inbox = openInbox();

    // When the restarted service discovers the request
    await inbox.refresh("requested");

    // Then the request, newer than the archive, wakes it
    expect(inboxMatches(inbox.list("requested").prs[0], "todo", now)).toEqual(true);
  });

  test("new commits and replies do not wake an archive with a cleared review request", async () => {
    // Given an archived PR with no outstanding request
    inbox = openInbox();
    await inbox.refresh("requested");
    await inbox.save(id, { action: "archive" });
    // And new commits and discussion from the author
    activity.head = "b".repeat(40);
    activity.events.push({ key: "general:123", actor: "author", kind: "reply", at: "2026-10-27" });
    row.updatedAt = "2026-10-27T00:00:00Z";

    // When an explicit history refresh loads the newer activity
    await inbox.refresh("requested", true);

    // Then only a new review request can wake this archive
    expect(inboxMatches(inbox.list("requested").prs[0], "archived", now)).toEqual(true);
  });

  test("a discovery started before Archive cannot treat the old request as a re-request", async () => {
    // Given a held discovery snapshot containing the old outstanding request
    await inbox.refresh("requested");
    const held = Promise.withResolvers<PullRequestRead[]>();
    const started = Promise.withResolvers<void>();
    const oldDiscovery = await source.searchPullRequests("requested");
    source.searchPullRequests = () => {
      started.resolve();
      return held.promise;
    };
    inbox = openInbox();
    const refresh = inbox.refresh("requested");
    await started.promise;

    // When Archive completes before that discovery starts loading its old activity
    await inbox.save(id, { action: "archive" });
    held.resolve(oldDiscovery);
    await refresh;

    // Then the stale request cannot undo the acknowledged archive
    expect(inbox.list("requested").prs[0]).toMatchObject({
      personal: { archived: true },
      status: { reviewRequested: false },
    });
  });

  test("failed reviewer removal leaves the last acknowledged inbox state intact", async () => {
    // Given a request I lack permission to remove
    await inbox.refresh("requested");
    source.removeReviewRequest = async () => {
      throw new Error("GitHub denied removal");
    };
    inbox = openInbox();

    // When Archive fails
    await inbox.save(id, { action: "archive" }).catch(() => {});

    // Then the server has not claimed either the archive or the removal succeeded
    expect(inbox.list("requested").prs[0]).toMatchObject({
      personal: { archived: false },
      status: { reviewRequested: true },
    });
  });

  test("a failed archive can be retried without poisoning later saves", async () => {
    // Given a temporary reviewer-removal failure
    await inbox.refresh("requested");
    let fail = true;
    const remove = source.removeReviewRequest.bind(source);
    source.removeReviewRequest = async (repo, number) => {
      if (fail) throw new Error("GitHub unavailable");
      await remove(repo, number);
    };
    inbox = openInbox();
    await inbox.save(id, { action: "archive" }).catch(() => {});

    // When Retry succeeds
    fail = false;
    await inbox.save(id, { action: "archive" });

    // Then the successful attempt acknowledges the intended archive
    expect(inbox.list("requested").prs[0]).toMatchObject({
      personal: { archived: true },
      status: { reviewRequested: false },
    });
  });

  test("archive then restore saves in order while GitHub removal is held", async () => {
    // Given a reviewer removal that has not completed
    await inbox.refresh("requested");
    const held = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const remove = source.removeReviewRequest.bind(source);
    source.removeReviewRequest = async (repo, number) => {
      started.resolve();
      await held.promise;
      await remove(repo, number);
    };
    inbox = openInbox();
    const archive = inbox.save(id, { action: "archive" });
    await started.promise;

    // When a newer Restore intent arrives before Archive finishes
    const restore = inbox.save(id, { action: "restore" });
    held.resolve();
    await Promise.all([archive, restore]);

    // Then Restore wins, and its removed request stays removed on GitHub until the next refresh
    expect(inbox.list("requested").prs[0].personal.archived).toEqual(false);
  });

  test("retrying an acknowledged archive does not remove a newly added review request", async () => {
    // Given a completed archive whose response may have been lost
    inbox = openInbox();
    await inbox.refresh("requested");
    await inbox.save(id, { action: "archive" });
    // And a new request that has not been discovered by Biff yet
    activity.reviewRequested = true;

    // When the original Archive is retried
    await inbox.save(id, { action: "archive" });

    // Then the new review request is not removed by that retry
    expect(activity.reviewRequested).toEqual(true);
  });

  test("re-review status survives a restart using the PR's persisted request and approvers", async () => {
    // Given my approval alongside an outstanding review request in the database
    activity.approvers = ["Me", "other"];
    await inbox.refresh("requested");
    await inbox.drain();
    await storage.close();

    // When the server restarts and reads the cached inbox before another GitHub refresh
    storage = new Storage(join(directory, "inbox.sqlite"));
    inbox = openInbox();
    const pr = inbox.list("requested").prs[0];

    // Then the cached PR already identifies the pending re-review
    expect(pr.status).toMatchObject({
      reviewRequested: true,
      viewerHasApproved: true,
      viewerReReviewRequested: true,
    });
  });

  test("publishing the requested re-review clears its status without erasing my approval", async () => {
    // Given a pending re-review after my prior approval
    activity.approvers = ["me"];
    await inbox.refresh("requested");

    // When GitHub acknowledges my new comment-only review
    inbox.recordReview(id, {
      id: 100,
      user: { login: "me" },
      body: "Reviewed again.",
      html_url: `${row.url}#pullrequestreview-100`,
      state: "COMMENTED",
      submitted_at: new Date(now + 1000).toISOString(),
    });

    // Then the old approval is retained but there is no pending re-review
    expect(inbox.list("requested").prs[0].status).toMatchObject({
      reviewRequested: false,
      viewerHasApproved: true,
      viewerReReviewRequested: false,
    });
  });

  test("archiving a re-review clears its pending status after GitHub removes the request", async () => {
    // Given my prior approval and a pending re-review
    activity.approvers = ["me"];
    await inbox.refresh("requested");

    // When the explicit archive is acknowledged
    await inbox.save(id, { action: "archive" });

    // Then the archived PR keeps my approval without a re-review indicator
    expect(inbox.list("requested").prs[0].status).toMatchObject({
      reviewRequested: false,
      viewerHasApproved: true,
      viewerReReviewRequested: false,
    });
  });

  test("another account does not inherit the previous viewer's re-review status", async () => {
    // Given a persisted re-review request with my approval
    activity.approvers = ["me"];
    await inbox.refresh("requested");

    // When a different authenticated account projects the saved PR
    inbox = openInbox(source, "different-account");
    const pr = inbox.list("requested").prs[0];

    // Then my earlier approval is not treated as that account's re-review
    expect(pr.status?.viewerReReviewRequested).toEqual(false);
  });

  test("my requested changes are projected from persisted review records after a restart", async () => {
    // Given another person's approval and my acknowledged request for changes
    activity.approvers = ["haislip"];
    await inbox.refresh("requested");
    inbox.recordReview(id, {
      id: 100,
      user: { login: "ME" },
      body: "Please update this.",
      html_url: `${row.url}#pullrequestreview-100`,
      state: "CHANGES_REQUESTED",
      submitted_at: "2026-10-27T03:00:00Z",
    });
    await inbox.drain();
    await storage.close();

    // When the cached PR is read after restart, before fetching GitHub again
    storage = new Storage(join(directory, "inbox.sqlite"));
    inbox = openInbox();
    const pr = inbox.list("requested").prs[0];

    // Then the list can name the approver and distinguish my requested changes
    expect(pr.status).toMatchObject({ approvers: ["haislip"], changeRequesters: ["ME"] });
  });

  test("another reviewer's requested changes are not attributed to me", async () => {
    // Given a PR with another reviewer's acknowledged change request
    await inbox.refresh("requested");
    inbox.recordReview(id, {
      id: 100,
      user: { login: "other" },
      body: "Please update this.",
      html_url: `${row.url}#pullrequestreview-100`,
      state: "CHANGES_REQUESTED",
    });

    // When the local inbox projects my personal status
    const pr = inbox.list("requested").prs[0];

    // Then the overall decision alone does not invent a request from me
    expect(pr.status?.viewerRequestedChanges).toEqual(false);
  });
  test("daemon startup refreshes both queues without a browser request", async () => {
    // Given a daemon-owned inbox with no mounted dashboard
    const discovered: string[] = [];
    const discover = source.searchPullRequests.bind(source);
    source.searchPullRequests = (view) => {
      discovered.push(view);
      return discover(view);
    };
    inbox = openInbox();
    // When its background loop starts
    inbox.start();
    await inbox.stop();
    // Then both discovery queues have refreshed
    expect(discovered).toEqual(["authored", "requested"]);
  });

  test("recently checked completed PRs do not join every routine refresh", async () => {
    // Given a completed PR whose metadata was just refreshed
    await inbox.refresh("authored");
    storage.db.query("UPDATE prs SET state='MERGED' WHERE id=?").run(id);
    storage.db.query("UPDATE inbox_tracked_prs SET checked_at_ms=? WHERE id=?").run(now, id);
    // And discovery no longer returns it
    onGitHub.state = "MERGED";
    const fetched: string[] = [];
    const lookUp = source.trackedPullRequests.bind(source);
    source.trackedPullRequests = (ids) => {
      fetched.push(...ids);
      return lookUp(ids);
    };
    inbox = openInbox();
    // When the next routine refresh runs
    await inbox.refresh("authored", false, false);
    // Then history remains local without another remote lookup
    expect(fetched).toEqual([]);
  });

  test("routine refreshes rotate completed history in bounded batches", async () => {
    // Given more completed PRs than one history batch can hold
    for (let number = 1; number <= 31; number++) {
      const saved = { ...row, number };
      storage.db.query("INSERT OR IGNORE INTO repositories(id) VALUES (?)").run("example/repo");
      storage.db
        .query(
          "INSERT INTO prs (id,number,title,url,repository,author,is_draft,updated_at,state) VALUES (?,?,?,?,?,?,0,?,'MERGED')",
        )
        .run(
          `example/repo/${number}`,
          number,
          saved.title,
          saved.url,
          "example/repo",
          saved.author.login,
          saved.updatedAt,
        );
      storage.db
        .query("INSERT INTO inbox_tracked_prs(id,view) VALUES (?,'authored')")
        .run(`example/repo/${number}`);
    }
    onGitHub.state = "MERGED";
    for (let number = 2; number <= 31; number++)
      source.add({ ...row, number }, activity, { state: "MERGED", tab: "authored" });
    const batches: string[][] = [];
    const lookUp = source.trackedPullRequests.bind(source);
    source.trackedPullRequests = (ids) => {
      batches.push(ids);
      return lookUp(ids);
    };
    inbox = openInbox();
    // When successive routine cycles encounter all history due at once
    await inbox.refresh("authored", false, false);
    await inbox.refresh("authored", false, false);
    // Then later cycles advance to the remaining history rather than revisiting the first batch
    expect(batches.map((batch) => batch.length)).toEqual([25, 6]);
  });

  test("a held conversation fetch that misses Biff's own comment leaves the PR's cache key empty", async () => {
    // Given a conversation fetch held in flight, which started before Biff's comment
    const response = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    source.conversation = async () => {
      started.resolve();
      await response.promise;
      return { comments: [], inline: [], reviews: [] };
    };
    const refresh = inbox.refresh("requested");
    await started.promise;
    // And Biff published a general comment GitHub acknowledged
    saveCommentReceipt(
      storage.db,
      id,
      { id: 7, body: "Thanks", user: { login: "me" }, html_url: "https://github.com/c/7" },
      "issue_comment",
    );
    // When the older conversation arrives
    response.resolve();
    await refresh;
    // Then the next refresh reads the whole conversation again
    expect(
      storage.db.query("SELECT conversation_pr_updated_at FROM prs WHERE id=?").get(id),
    ).toEqual({ conversation_pr_updated_at: null });
  });

  test("a re-request after an archive that raced a held refresh wakes the PR", async () => {
    // Given a refresh held after it read my outstanding request
    await inbox.refresh("requested");
    const held = heldDiscovery();
    const refresh = inbox.refresh("requested");
    await held.started;
    // And Archive removed that request while the refresh was held
    await inbox.save(id, { action: "archive" });
    held.release();
    await refresh;
    // When the author requests my review again a minute later
    now += 60_000;
    activity.reviewRequested = true;
    await inbox.refresh("requested");
    // Then the PR is back in Todo
    expect(inboxMatches(inbox.list("requested").prs[0], "todo", now)).toEqual(true);
  });

  test("a review submitted while a refresh is held answers the request that refresh read", async () => {
    // Given a refresh held after it read my outstanding request
    await inbox.refresh("requested");
    const held = heldDiscovery();
    const refresh = inbox.refresh("requested");
    await held.started;
    // And a minute later I submitted a review, which removes the request on GitHub
    now += 60_000;
    activity.reviewRequested = false;
    const submitted = new Date(now).toISOString();
    activity.events.push({ key: "review:50", actor: "me", at: submitted, kind: "review" });
    inbox.recordReview(id, {
      id: 50,
      user: { login: "me" },
      body: "Looks fine",
      html_url: `${row.url}#pullrequestreview-50`,
      state: "COMMENTED",
      submitted_at: submitted,
    });
    // When the held refresh finishes
    held.release();
    await refresh;
    // Then the PR no longer needs my review
    expect(inbox.list("requested").prs[0].needsReview).toEqual(false);
  });

  test("reopening an automatically archived PR takes it out of the archive", async () => {
    // Given a requested PR that merged eight days ago and archived itself
    await inbox.refresh("requested");
    merged(now - 8 * day);
    await inbox.refresh("requested");
    // And GitHub reopens it
    onGitHub.state = "OPEN";
    onGitHub.closedAt = null;
    // When the queue refreshes
    await inbox.refresh("requested", true);
    // Then the PR is no longer archived
    expect(inbox.list("requested").prs[0].autoArchivedAt).toBeUndefined();
  });

  /** Hold the next discovery after it reads GitHub, until `release`; `started` resolves then. */
  function heldDiscovery() {
    const load = source.searchPullRequests.bind(source);
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    source.searchPullRequests = async (tab) => {
      const reads = await load(tab);
      started.resolve();
      await gate.promise;
      source.searchPullRequests = load;
      return reads;
    };
    return { started: started.promise, release: () => gate.resolve() };
  }

  /** Hold the next conversation fetch after it reads GitHub, until `release`; `started` resolves then. */
  function heldConversation() {
    const load = source.conversation.bind(source);
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    source.conversation = async (repo, number) => {
      const conversation = await load(repo, number);
      started.resolve();
      await gate.promise;
      source.conversation = load;
      return conversation;
    };
    return { started: started.promise, release: () => gate.resolve() };
  }
});
