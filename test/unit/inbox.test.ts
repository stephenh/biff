import { reviewIdFor } from "./reviewIds";
import { commentReads, commentReadSnapshot } from "../../server/reviewStore";
import { followUpHunk } from "../../server/followUps";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { Inbox } from "../../server/inbox";
import { Storage } from "../../server/storage";
import { inboxMatches, type PullActivity } from "../../shared/inbox";
import type { PullRequestSummary } from "../../shared/types";
import type { TrackedPullRequest } from "../../shared/inbox";
import { createApi } from "../../server/api";
import { GitHub } from "../../server/github";
import { Workspaces } from "../../server/workspaces";
import { apiClient } from "./apiClient";
import { offlineGitHub } from "./offlineGitHub";

const day = 86_400_000;
const flaggedBlock = {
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
  let activity: PullActivity;
  const id = "example/repo/1";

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
      headAuthor: "author",
      reviewRequested: true,
      reviewDecision: "REVIEW_REQUIRED",
      checks: "Passing",
      events: [],
    };
    storage = new Storage(join(directory, "inbox.sqlite"));
    inbox = new Inbox(
      storage,
      "me",
      {
        dashboard: async () => [structuredClone(row)],
        dashboardActivity: async () => structuredClone(activity),
        removeReviewRequest: async () => {
          activity.reviewRequested = false;
        },
      },
      () => now,
    );
  });
  afterEach(async () => {
    await inbox.drain();
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  test("saved queues appear immediately after a restart while GitHub refreshes", async () => {
    // Given a persisted queue older than the refresh interval
    await inbox.refresh("authored");
    await inbox.drain();
    await storage.close();
    now += 180_000;
    const remote = Promise.withResolvers<PullRequestSummary[]>();
    storage = new Storage(join(directory, "inbox.sqlite"));
    inbox = new Inbox(
      storage,
      "me",
      { dashboard: () => remote.promise, dashboardActivity: async () => activity },
      () => now,
    );

    // When the dashboard opens while GitHub is still responding
    const saved = inbox.queue("authored");
    remote.resolve([row]);

    // Then the persisted title is already available
    expect(saved.items.map((pr) => pr.title)).toEqual(["A PR"]);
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
    inbox = new Inbox(
      storage,
      "me",
      { dashboard: async () => [row], dashboardActivity: async () => activity },
      () => now,
    );
    const pr = inbox.queue("authored").items[0]!;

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
    expect(inboxMatches(inbox.queue("authored").items[0]!, "all", now)).toEqual(true);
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
    expect(inbox.queue("authored").items[0]!.personal.snoozeUntil).toEqual(now + 86_400_000);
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
    expect(inboxMatches(inbox.queue("authored").items[0]!, "snoozed", now)).toEqual(true);
  });

  test("new commits do not create unread messages", async () => {
    // Given a PR without unread discussion
    await inbox.refresh("authored");

    // When a newer head arrives
    activity.head = "b".repeat(40);
    row.updatedAt = "2026-10-19T00:00:00Z";
    await inbox.refresh("authored");

    // Then commit state is not confused with unread discussion
    expect(inbox.queue("authored").items[0]!.unread).toEqual(false);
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
    expect(inbox.queue("authored").items[0]!.unreadThreads).toEqual(1);
  });

  test("opening the queue does not acknowledge new activity", async () => {
    // Given an unread PR
    activity.events = [
      { key: "inline:1", thread: "inline:1", actor: "me", at: "", kind: "reply" },
      { key: "inline:2", thread: "inline:1", actor: "author", at: "", kind: "reply" },
    ];
    await inbox.refresh("authored");

    // When its queue is read repeatedly
    inbox.queue("authored");
    inbox.queue("authored");

    // Then it remains unread
    expect(inbox.queue("authored").items[0]!.unread).toEqual(true);
  });

  test("undo restores an archived PR across both queues", async () => {
    // Given the same PR in both queues
    await inbox.refresh("authored");
    await inbox.refresh("requested");
    const receipt = inbox.act(id, { action: "archive" });

    // When the archive is undone
    inbox.act(id, { action: "undo", token: receipt.undo! });

    // Then the review-requested copy is restored too
    expect(inbox.queue("requested").items[0]!.personal.archived).toEqual(false);
  });

  test("undo cannot overwrite a newer personal choice", async () => {
    // Given an archive receipt followed by a newer snooze decision
    await inbox.refresh("authored");
    const receipt = inbox.act(id, { action: "archive" });
    inbox.act(id, { action: "snooze" });

    // When an older tab tries to undo its archive
    function undo() {
      inbox.act(id, { action: "undo", token: receipt.undo! });
    }

    // Then the newer decision is protected
    expect(undo).toThrow("This PR changed since that action");
  });

  test("GitHub failures preserve the last queue", async () => {
    // Given a persisted queue
    await inbox.refresh("authored");
    await inbox.drain();
    await storage.close();
    storage = new Storage(join(directory, "inbox.sqlite"));
    inbox = new Inbox(
      storage,
      "me",
      {
        dashboard: async () => {
          throw new Error("offline");
        },
        dashboardActivity: async () => activity,
      },
      () => now,
    );

    // When GitHub cannot refresh it
    await inbox.refresh("authored");

    // Then the last saved PR remains available
    expect(inbox.queue("authored").items.map((pr) => pr.title)).toEqual(["A PR"]);
  });

  test("the public API persists Archive without removing the GitHub snapshot", async () => {
    // Given a populated inbox served by the local API
    await inbox.refresh("authored");
    const api = createApi({
      inbox,
      github: new GitHub(offlineGitHub, storage),
      workspaces: new Workspaces(storage),
      storage,
    });

    // When the browser archives the PR through its normal procedures
    await apiClient(api).inbox.triage.mutate({
      pr: { repo: "example/repo", number: 1 },
      change: { action: "archive" },
    });
    const queue = await apiClient(api).inbox.queue.query({ view: "authored" });

    // Then the snapshot remains available for the Archived filter
    expect(queue.items[0]).toMatchObject({ id, title: "A PR", personal: { archived: true } });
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
    await commentReads(storage, reviewIdFor(storage, id), ["github:1"]);

    // Then the second reply remains unread
    expect(inbox.queue("authored").items[0]!.unreadThreads).toEqual(1);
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
    expect(inbox.queue("authored").items[0]).toMatchObject({ unreadThreads: 0, unread: false });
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
    expect(inbox.queue("authored").items[0]!.unreadThreads).toEqual(0);
  });

  test("replies count in threads the viewer joined without starting", async () => {
    // Given a thread started by a reviewer and joined by the viewer
    activity.events.push(
      { key: "inline:1", thread: "inline:1", actor: "reviewer", at: "2026-10-18", kind: "reply" },
      { key: "inline:2", thread: "inline:1", actor: "me", at: "2026-10-18", kind: "reply" },
    );
    await inbox.refresh("authored");

    // When the author replies after the baseline was read
    activity.events.push({
      key: "inline:3",
      thread: "inline:1",
      actor: "author",
      at: "2026-10-19",
      kind: "reply",
    });
    await inbox.refresh("authored");

    // Then participation in the saved discussion qualifies the reply
    expect(inbox.queue("authored").items[0]!.unreadThreads).toEqual(1);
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
    inbox = new Inbox(
      storage,
      "me",
      {
        dashboard: async () => [],
        dashboardActivity: async () => activity,
        trackedPullRequests: async () => [{ pr: row, state: "OPEN", view: "requested" }],
      },
      () => now,
    );

    // When the reopened inbox refreshes
    await inbox.refresh("requested");

    // Then the known open review remains in the queue
    expect(inbox.queue("requested").items.map((pr) => pr.id)).toEqual([id]);
  });

  test.each(["CLOSED", "MERGED"] as const)(
    "read %s reviews archive seven days after closure",
    async (state) => {
      // Given a read PR that previously requested review
      await inbox.refresh("requested");
      // And GitHub confirms it closed seven days ago, not just when Biff noticed it
      inbox = new Inbox(
        storage,
        "me",
        {
          dashboard: async () => [],
          dashboardActivity: async () => activity,
          trackedPullRequests: async () => [
            { pr: row, state, closedAt: new Date(now - 7 * day).toISOString(), view: "requested" },
          ],
        },
        () => now,
      );

      // When refreshing the queue
      await inbox.refresh("requested");

      // Then it moves to locally searchable history instead of disappearing
      expect(
        inbox
          .queue("requested")
          .items.filter((pr) => inboxMatches(pr, "archived", now))
          .map((pr) => pr.id),
      ).toEqual([id]);
    },
  );

  test("failed status checks preserve remembered reviews", async () => {
    // Given a requested PR that disappears from search
    await inbox.refresh("requested");
    // And GitHub cannot establish its current state
    inbox = new Inbox(
      storage,
      "me",
      {
        dashboard: async () => [],
        dashboardActivity: async () => activity,
        trackedPullRequests: async () => {
          throw new Error("GitHub unavailable");
        },
      },
      () => now,
    );

    // When refreshing the queue fails
    await inbox.refresh("requested");

    // Then its last saved entry is retained for retry
    expect(inbox.queue("requested").items.map((pr) => pr.id)).toEqual([id]);
  });

  test("retained reviews preserve personal archive and snooze choices", async () => {
    // Given an archived and snoozed review
    await inbox.refresh("requested");
    inbox.act(id, { action: "archive" });
    inbox.act(id, { action: "snooze" });
    // And the PR remains open after its review request clears
    inbox = new Inbox(
      storage,
      "me",
      {
        dashboard: async () => [],
        dashboardActivity: async () => activity,
        trackedPullRequests: async () => [{ pr: row, state: "OPEN", view: "requested" }],
      },
      () => now,
    );

    // When the remembered review is refreshed
    await inbox.refresh("requested");

    // Then refresh does not reset the user's queue choices
    expect(inbox.queue("requested").items[0].personal).toMatchObject({
      archived: true,
      snoozeUntil: now + 86_400_000,
    });
  });

  test("a manually submitted URL recovers an open PR absent from discovery", async () => {
    // Given an open PR that has never appeared in any saved queue
    inbox = new Inbox(
      storage,
      "me",
      {
        dashboard: async () => [],
        dashboardActivity: async () => activity,
        trackedPullRequests: async () => [{ pr: row, state: "OPEN", view: "requested" }],
      },
      () => now,
    );
    const api = createApi({
      inbox,
      github: new GitHub(offlineGitHub, storage),
      workspaces: new Workspaces(storage),
      storage,
    });

    // When the URL box registers it before opening the review
    await apiClient(api).inbox.track.mutate({ pr: { repo: "example/repo", number: 1 } });
    await inbox.refresh("requested");

    // Then the recovered review survives the next discovery search
    expect(inbox.queue("requested").items.map((pr) => pr.id)).toEqual([id]);
  });

  test("manual recovery during a refresh is not overwritten by the older snapshot", async () => {
    // Given a remembered review whose status check is in flight
    await inbox.refresh("requested");
    const started = Promise.withResolvers<void>();
    const remote = Promise.withResolvers<TrackedPullRequest[]>();
    const second = { ...row, number: 2 };
    inbox = new Inbox(
      storage,
      "me",
      {
        dashboard: async () => [],
        dashboardActivity: async () => activity,
        trackedPullRequests: async (ids) => {
          if (ids[0] === id) {
            started.resolve();
            return remote.promise;
          }
          return [{ pr: second, state: "OPEN", view: "requested" }];
        },
      },
      () => now,
    );
    const refresh = inbox.refresh("requested");
    await started.promise;

    // When another PR is manually recovered before that status check finishes
    await inbox.track("example/repo", "2");
    remote.resolve([{ pr: row, state: "OPEN", view: "requested" }]);
    await refresh;

    // Then the older refresh preserves both memberships
    expect(
      inbox
        .queue("requested")
        .items.map((pr) => pr.id)
        .sort(),
    ).toEqual([id, "example/repo/2"]);
  });

  test("a full discovery page does not evict a remembered review", async () => {
    // Given an old review that no longer appears in discovery
    await inbox.refresh("requested");
    // And a full page of newly requested reviews
    inbox = new Inbox(
      storage,
      "me",
      {
        dashboard: async () =>
          Array.from({ length: 100 }, (_, index) => ({ ...row, number: index + 2 })),
        dashboardActivity: async () => activity,
        trackedPullRequests: async () => [{ pr: row, state: "OPEN", view: "requested" }],
      },
      () => now,
    );

    // When discovery and remembered reviews are combined
    await inbox.refresh("requested");

    // Then all 101 reviews remain available
    expect(inbox.queue("requested").items).toHaveLength(101);
  });

  test("a recently merged read PR remains active for seven days", async () => {
    // Given a read PR merged six days ago
    await inbox.refresh("requested");
    inbox = new Inbox(storage, "me", closedSource(row, activity, now - 6 * day), () => now);

    // When checking its status
    await inbox.refresh("requested");

    // Then it remains in the active inbox with its merged status
    expect(inbox.queue("requested").items[0]).toMatchObject({
      id,
      state: "MERGED",
      archivedAt: undefined,
    });
  });

  test("unread replies block automatic archival beyond seven days", async () => {
    // Given a read PR merged eight days ago
    await inbox.refresh("requested");
    inbox = new Inbox(storage, "me", closedSource(row, activity, now - 8 * day), () => now);
    // And a reply arrives in a thread I started
    activity.events.push(
      { key: "inline:1", thread: "inline:1", actor: "me", at: "", kind: "reply" },
      { key: "inline:2", thread: "inline:1", actor: "author", at: "", kind: "reply" },
    );

    // When fetching current discussion activity
    await inbox.refresh("requested");

    // Then the newly unread PR stays active beyond the ordinary seven-day window
    expect(
      inbox.queue("requested").items.filter((pr) => inboxMatches(pr, "todo", now)),
    ).toMatchObject([{ id, unread: true }]);
  });

  test("unread replies never time out into archival", async () => {
    // Given an unread reply on a PR merged ninety days ago
    activity.events = [
      { key: "inline:1", thread: "inline:1", actor: "me", at: "", kind: "reply" },
      { key: "inline:2", thread: "inline:1", actor: "author", at: "", kind: "reply" },
    ];
    await inbox.refresh("requested");
    inbox = new Inbox(storage, "me", closedSource(row, activity, now - 90 * day), () => now);

    // When checking archival eligibility
    await inbox.refresh("requested");

    // Then unread discussion keeps it in Todo instead of timing out
    expect(
      inbox
        .queue("requested")
        .items.filter((pr) => inboxMatches(pr, "todo", now))
        .map((pr) => pr.id),
    ).toEqual([id]);
  });

  test("explicit follow-ups keep old merged reviews active indefinitely", async () => {
    // Given a ninety-day-old merged PR with a deliberate follow-up
    await inbox.refresh("requested");
    await followUpHunk(storage, reviewIdFor(storage, id), "pr", flaggedBlock, "head", true);
    inbox = new Inbox(storage, "me", closedSource(row, activity, now - 90 * day), () => now);

    // When the retention policy runs
    await inbox.refresh("requested");

    // Then the follow-up remains in the active queue
    expect(
      inbox.queue("requested").items.filter((pr) => inboxMatches(pr, "follow-ups", now)),
    ).toMatchObject([{ id, followUpCount: 1 }]);
  });

  test("clearing the last follow-up allows an old merged review to archive", async () => {
    // Given an old merged PR retained by a follow-up
    await inbox.refresh("requested");
    await followUpHunk(storage, reviewIdFor(storage, id), "pr", flaggedBlock, "head", true);
    inbox = new Inbox(storage, "me", closedSource(row, activity, now - 90 * day), () => now);
    await inbox.refresh("requested");

    // When the user clears that follow-up and the queue refreshes
    await followUpHunk(storage, reviewIdFor(storage, id), "pr", flaggedBlock, "head", false);
    await inbox.refresh("requested");

    // Then the completed work moves to Archived
    expect(
      inbox
        .queue("requested")
        .items.filter((pr) => inboxMatches(pr, "archived", now))
        .map((pr) => pr.id),
    ).toEqual([id]);
  });

  test("opening a manual URL does not restore an old merged PR", async () => {
    // Given a PR merged a month ago, absent from all queues
    inbox = new Inbox(storage, "me", closedSource(row, activity, now - 30 * day), () => now);

    // When it is manually opened and refreshed six days later
    await inbox.track("example/repo", "1");
    now += 6 * day;
    await inbox.refresh("requested");

    // Then reading history does not undo automatic archival
    expect(
      inbox
        .queue("requested")
        .items.filter((pr) => inboxMatches(pr, "archived", now))
        .map((pr) => pr.id),
    ).toEqual([id]);
  });

  test("explicit Restore grants seven days without extending on navigation", async () => {
    // Given an archived month-old review
    await inbox.refresh("requested");
    inbox = new Inbox(storage, "me", closedSource(row, activity, now - 30 * day), () => now);
    await inbox.refresh("requested");
    // And the user explicitly restores it from history
    inbox.act(id, { action: "restore" });
    now += 6 * day;
    await inbox.refresh("requested");

    // When a reload occurs, followed by another two days
    await inbox.track("example/repo", "1");
    now += 2 * day;
    await inbox.refresh("requested");

    // Then reloading an active review has not extended its recovery window
    expect(
      inbox
        .queue("requested")
        .items.filter((pr) => inboxMatches(pr, "archived", now))
        .map((pr) => pr.id),
    ).toEqual([id]);
  });

  test("ordinary refreshes leave manually archived GitHub snapshots untouched", async () => {
    // Given a PR already archived by the retention policy
    await inbox.refresh("requested");
    inbox = new Inbox(storage, "me", closedSource(row, activity, now - 30 * day), () => now);
    await inbox.refresh("requested");
    inbox.act(id, { action: "archive" });
    // And a remote title change after archival
    row.title = "Changed remotely";

    // When normal queue polling continues
    now += day;
    await inbox.refresh("requested");

    // Then the archived snapshot was not fetched in the background
    expect(inbox.queue("requested").items[0].title).toBe("A PR");
  });

  test("explicit history refresh updates archived snapshots", async () => {
    // Given an archived PR whose remote title has changed
    await inbox.refresh("requested");
    inbox = new Inbox(storage, "me", closedSource(row, activity, now - 30 * day), () => now);
    await inbox.refresh("requested");
    // And the new remote title
    row.title = "Changed remotely";

    // When the reader explicitly refreshes history
    await inbox.refresh("requested", true);

    // Then the archived record receives the fresh GitHub data
    expect(inbox.queue("requested").items[0].title).toBe("Changed remotely");
  });

  test("archived records remain searchable after a year and a restart", async () => {
    // Given an archived PR in durable storage
    await inbox.refresh("requested");
    const source = closedSource(row, activity, now - 30 * day);
    inbox = new Inbox(storage, "me", source, () => now);
    await inbox.refresh("requested");
    await inbox.drain();
    await storage.close();

    // When Biff restarts more than a year later
    now += 366 * day;
    storage = new Storage(join(directory, "inbox.sqlite"));
    inbox = new Inbox(storage, "me", source, () => now);

    // Then history is retained without returning it to the active queue
    expect(
      inbox
        .queue("requested")
        .items.filter((pr) => inboxMatches(pr, "archived", now))
        .map((pr) => pr.title),
    ).toEqual(["A PR"]);
  });

  test("discussion failures cannot archive a potentially unread closed review", async () => {
    // Given an old, read review whose latest discussion cannot be loaded
    await inbox.refresh("requested");
    inbox = new Inbox(
      storage,
      "me",
      {
        ...closedSource(row, activity, now - 30 * day),
        dashboardActivity: async () => {
          throw new Error("offline");
        },
      },
      () => now,
    );

    // When the metadata refresh succeeds but discussion refresh fails
    await inbox.refresh("requested");

    // Then Biff preserves active visibility until unread state can be established
    expect(inbox.queue("requested").items[0].archivedAt).toEqual(undefined);
  });

  test("a new local follow-up reactivates an already archived PR", async () => {
    // Given an archived review linked to local work
    await inbox.refresh("requested");
    inbox = new Inbox(storage, "me", closedSource(row, activity, now - 30 * day), () => now);
    await inbox.refresh("requested");

    // When a follow-up is added without opening the PR page
    await followUpHunk(storage, reviewIdFor(storage, id), "pr", flaggedBlock, "head", true);

    // Then local queue polling restores its active follow-up visibility
    expect(
      inbox
        .queue("requested")
        .items.filter((pr) => inboxMatches(pr, "follow-ups", now))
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
    expect(inbox.queue("authored").items[0]!.unreadThreads).toEqual(2);
  });

  test("thread acknowledgements through the public API update the dashboard", async () => {
    // Given my PR with one unread thread
    row.author.login = "me";
    activity.events = [
      { key: "inline:1", thread: "inline:1", actor: "reviewer", at: "", kind: "reply" },
    ];
    await inbox.refresh("authored");
    const api = createApi({
      inbox,
      storage,
      github: new GitHub(offlineGitHub, storage),
      workspaces: new Workspaces(storage),
    });

    // When the reader acknowledges its exact displayed message
    await apiClient(api).review.saveCommentReads.mutate({
      review: { repo: "example/repo", number: 1 },
      keys: ["github:1"],
    });

    // Then the dashboard uses that same persisted receipt immediately
    expect(inbox.queue("authored").items[0]!.unreadThreads).toEqual(0);
  });

  test("a reply arriving after acknowledgement reopens only its conversation", async () => {
    // Given an acknowledged thread I participated in on someone else's PR
    activity.events = [
      { key: "inline:1", thread: "inline:1", actor: "me", at: "", kind: "reply" },
      { key: "inline:2", thread: "inline:1", actor: "author", at: "", kind: "reply" },
      { key: "inline:3", thread: "inline:3", actor: "other", at: "", kind: "reply" },
    ];
    await inbox.refresh("requested");
    await commentReads(storage, reviewIdFor(storage, id), ["github:2"]);

    // When another reply arrives in my thread
    activity.events.push({
      key: "inline:4",
      thread: "inline:1",
      actor: "author",
      at: "",
      kind: "reply",
    });
    await inbox.refresh("requested");

    // Then the unrelated thread does not contribute to my queue
    expect(inbox.queue("requested").items[0]!.unreadThreads).toEqual(1);
  });

  test("a review request stays Todo after its last reply is read", async () => {
    // Given a requested review with one reply to my thread
    activity.events = [
      { key: "inline:1", thread: "inline:1", actor: "me", at: "", kind: "reply" },
      { key: "inline:2", thread: "inline:1", actor: "author", at: "", kind: "reply" },
    ];
    await inbox.refresh("requested");

    // When I read that reply
    await commentReads(storage, reviewIdFor(storage, id), ["github:2"]);

    // Then the review request alone keeps it in Todo
    expect(inboxMatches(inbox.queue("requested").items[0], "todo", now)).toEqual(true);
  });

  test("clearing a review request leaves a read PR only in All", async () => {
    // Given a tracked requested review
    await inbox.refresh("requested");
    // And GitHub no longer requests my review
    activity.reviewRequested = false;
    inbox = new Inbox(
      storage,
      "me",
      {
        dashboard: async () => [],
        dashboardActivity: async () => activity,
        trackedPullRequests: async () => [{ pr: row, state: "OPEN", view: "requested" }],
      },
      () => now,
    );

    // When the retained PR refreshes
    await inbox.refresh("requested");

    // Then read history is kept without being treated as outstanding work
    expect(
      (["todo", "waiting", "follow-ups", "archived", "all"] as const).filter((filter) =>
        inboxMatches(inbox.queue("requested").items[0], filter, now),
      ),
    ).toEqual(["all"]);
  });

  test("a follow-up retains a PR after its review request clears", async () => {
    // Given a PR without an outstanding review request
    activity.reviewRequested = false;
    await inbox.refresh("requested");

    // When I flag a follow-up
    await followUpHunk(storage, reviewIdFor(storage, id), "pr", flaggedBlock, "head", true);

    // Then the remembered work belongs in Todo
    expect(inboxMatches(inbox.queue("requested").items[0], "todo", now)).toEqual(true);
  });

  test("my approval archives a completed PR immediately", async () => {
    // Given my approval on a PR that just merged without outstanding discussion
    activity.approvers = ["me"];
    await inbox.refresh("requested");
    inbox = new Inbox(storage, "me", closedSource(row, activity, now), () => now);

    // When its merged status refreshes
    await inbox.refresh("requested");

    // Then approval skips the seven-day wait
    expect(inboxMatches(inbox.queue("requested").items[0], "archived", now)).toEqual(true);
  });

  test("another reviewer's approval does not skip my seven-day wait", async () => {
    // Given someone else's approval on a newly merged PR
    activity.approvers = ["someone-else"];
    await inbox.refresh("requested");
    inbox = new Inbox(storage, "me", closedSource(row, activity, now), () => now);

    // When its merged status refreshes
    await inbox.refresh("requested");

    // Then it has not automatically archived
    expect(inboxMatches(inbox.queue("requested").items[0], "archived", now)).toEqual(false);
  });

  test("approval never auto-archives an open PR", async () => {
    // Given my approved but still open PR
    activity.approvers = ["me"];

    // When it refreshes
    await inbox.refresh("requested");

    // Then it remains outside Archived
    expect(inboxMatches(inbox.queue("requested").items[0], "archived", now)).toEqual(false);
  });

  test("reading the last reply allows immediate archival of my approved merged PR", async () => {
    // Given my approved merged PR retained by one unread reply
    activity.approvers = ["me"];
    activity.events = [
      { key: "inline:1", thread: "inline:1", actor: "me", at: "", kind: "reply" },
      { key: "inline:2", thread: "inline:1", actor: "author", at: "", kind: "reply" },
    ];
    await inbox.refresh("requested");
    inbox = new Inbox(storage, "me", closedSource(row, activity, now), () => now);
    await inbox.refresh("requested");

    // When I explicitly read the reply without another GitHub refresh
    await commentReads(storage, reviewIdFor(storage, id), ["github:2"]);

    // Then local polling moves the completed PR to Archived
    expect(inboxMatches(inbox.queue("requested").items[0], "archived", now)).toEqual(true);
  });

  test("a new reply reactivates an automatically archived PR", async () => {
    // Given an automatically archived PR containing my comment
    activity.approvers = ["me"];
    activity.events = [{ key: "inline:1", thread: "inline:1", actor: "me", at: "", kind: "reply" }];
    await inbox.refresh("requested");
    inbox = new Inbox(storage, "me", closedSource(row, activity, now - 30 * day), () => now);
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
    expect(inboxMatches(inbox.queue("requested").items[0], "todo", now)).toEqual(true);
  });

  test("manual archive overrides a local follow-up", async () => {
    // Given a manually archived PR
    await inbox.refresh("requested");
    inbox.act(id, { action: "archive" });

    // When a follow-up is added from linked local work
    await followUpHunk(storage, reviewIdFor(storage, id), "pr", flaggedBlock, "head", true);

    // Then manual intent still hides it from Todo
    expect(inboxMatches(inbox.queue("requested").items[0], "todo", now)).toEqual(false);
  });

  test("closure metadata cannot archive a PR before its new discussion arrives", async () => {
    // Given my approved open PR with no previously unread messages
    activity.approvers = ["me"];
    await inbox.refresh("requested");
    // And closure metadata arrives before a held discussion refresh
    const held = Promise.withResolvers<PullActivity>();
    const started = Promise.withResolvers<void>();
    row.updatedAt = new Date(now).toISOString();
    inbox = new Inbox(
      storage,
      "me",
      {
        ...closedSource(row, activity, now),
        dashboardActivity: () => {
          started.resolve();
          return held.promise;
        },
      },
      () => now,
    );
    const refresh = inbox.refresh("requested");
    await started.promise;

    // When local polling runs while GitHub discussion is still loading
    const snapshot = inbox.queue("requested");
    held.resolve(activity);
    await refresh;

    // Then the in-flight snapshot does not prematurely archive completed work
    expect(snapshot.items[0].archivedAt).toEqual(undefined);
  });
  for (const [event, state, decision, approvers] of [
    ["COMMENT", "COMMENTED", "REVIEW_REQUIRED", ["other", "me"]],
    ["APPROVE", "APPROVED", "APPROVED", ["other", "me"]],
    ["REQUEST_CHANGES", "CHANGES_REQUESTED", "CHANGES_REQUESTED", ["other"]],
  ] as const) {
    test(`${event} updates the saved inbox immediately after GitHub accepts it`, async () => {
      // Given a saved review request and a held GitHub submission
      activity.approvers = ["other", "me"];
      await inbox.refresh("requested");
      const held = Promise.withResolvers<string>();
      const started = Promise.withResolvers<void>();
      const github = new GitHub(async (args, options) => {
        if (args[2] === "repos/example/repo/pulls/1")
          return JSON.stringify({ head: { sha: activity.head } });
        if (args[2] === "repos/example/repo/pulls/1/reviews" && options?.input) {
          started.resolve();
          return held.promise;
        }
        throw new Error(`Unexpected GitHub request: ${args.join(" ")}`);
      }, storage);
      const api = createApi({ github, inbox, workspaces: new Workspaces(storage), storage });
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

      // When GitHub acknowledges the review
      held.resolve(
        JSON.stringify({
          id: 42,
          user: { login: "me" },
          body: "My review",
          state,
          submitted_at: "2026-10-24T00:00:00Z",
        }),
      );
      const result = await response;

      // Then the durable snapshot changes only after success, without another GitHub read
      expect(before?.needsReview).toEqual(true);
      expect(result.id).toEqual(42);
      expect(inbox.act(id, { action: "set", personal: before!.personal }).item).toMatchObject({
        needsReview: false,
        activity: {
          reviewRequested: false,
          reviewDecision: decision,
          approvers: [...approvers].sort(),
          events: [
            {
              key: "review:42",
              actor: "me",
              at: "2026-10-24T00:00:00Z",
              kind: "review",
              hasBody: true,
            },
          ],
        },
      });
    });
  }

  test("a failed review leaves the saved request intact", async () => {
    // Given a saved review request and a GitHub rejection
    await inbox.refresh("requested");
    const github = new GitHub(async (args) => {
      if (args[2] === "repos/example/repo/pulls/1")
        return JSON.stringify({ head: { sha: activity.head } });
      throw new Error("Review rejected");
    }, storage);
    const api = createApi({ github, inbox, workspaces: new Workspaces(storage), storage });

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
    expect(inbox.queue("requested").items[0].activity).toEqual({
      ...activity,
      approvers: [],
      changeRequesters: [],
      viewerHasApproved: false,
      viewerRequestedChanges: false,
      viewerReReviewRequested: false,
    });
  });

  test("an in-flight refresh cannot undo an acknowledged review", async () => {
    // Given a stored PR and a held refresh with the old review request
    await inbox.refresh("requested");
    const held = Promise.withResolvers<PullActivity>();
    const started = Promise.withResolvers<void>();
    inbox = new Inbox(
      storage,
      "me",
      {
        dashboard: async () => [row],
        dashboardActivity: () => {
          started.resolve();
          return held.promise;
        },
      },
      () => now,
    );
    const refresh = inbox.refresh("requested");
    await started.promise;

    // When approval succeeds before the old refresh finishes
    inbox.recordReview(id, {
      id: 42,
      user: { login: "me" },
      body: "",
      html_url: `${row.url}#pullrequestreview-42`,
      state: "APPROVED",
      submitted_at: "2026-10-24T00:00:00Z",
    });
    held.resolve(activity);
    await refresh;

    // Then the published approval survives the stale snapshot
    expect(inbox.queue("requested").items[0]).toMatchObject({
      needsReview: false,
      activity: { reviewDecision: "APPROVED", approvers: ["me"] },
    });
  });
  test("dashboard refresh persists bot read receipts", async () => {
    // Given automated messages and human feedback on my PR
    inbox = new Inbox(
      storage,
      "author",
      { dashboard: async () => [row], dashboardActivity: async () => activity },
      () => now,
    );
    activity.events = [
      { key: "general:1", thread: "general", actor: "linear-code[bot]", at: "", kind: "reply" },
      { key: "inline:2", thread: "inline:2", actor: "homebound-team-bot", at: "", kind: "reply" },
      { key: "general:3", thread: "general", actor: "reviewer", at: "", kind: "reply" },
    ];

    // When the dashboard refreshes without opening a conversation
    await inbox.refresh("authored");
    await inbox.drain();

    // Then the backend has acknowledged only the automated messages
    expect(commentReadSnapshot(storage, id)).toEqual(["general:1", "github:2"]);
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
    inbox = new Inbox(
      storage,
      "me",
      {
        dashboard: async () => [row],
        dashboardActivity: async () => {
          throw new Error("offline");
        },
      },
      () => now,
    );

    // When the summary refreshes and the server restarts
    await inbox.refresh("authored");
    await inbox.drain();
    await storage.close();
    storage = new Storage(join(directory, "inbox.sqlite"));
    inbox = new Inbox(
      storage,
      "me",
      { dashboard: async () => [row], dashboardActivity: async () => activity },
      () => now,
    );

    // Then the new summary and old activity are both available through the inbox API
    expect(inbox.queue("authored").items[0]).toMatchObject({
      ...row,
      activity,
      activityError: "offline",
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
    inbox = new Inbox(
      storage,
      "different-account",
      { dashboard: async () => [row], dashboardActivity: async () => activity },
      () => now,
    );
    const pr = inbox.queue("requested").items[0];

    // Then the old account's participation does not create unread replies for the new account
    expect(pr.unreadThreads).toEqual(0);
  });

  test("publication receipts recognize the server identity regardless of login casing", async () => {
    // Given a cached request and an authenticated login with different capitalization
    await inbox.refresh("requested");
    inbox = new Inbox(
      storage,
      "ME",
      { dashboard: async () => [row], dashboardActivity: async () => activity },
      () => now,
    );

    // When the authenticated user publishes an approval
    inbox.recordReview(id, {
      id: 99,
      user: { login: "me" },
      body: "",
      html_url: `${row.url}#pullrequestreview-99`,
      state: "APPROVED",
    });

    // Then the receipt clears the user's review request
    expect(inbox.queue("requested").items[0].needsReview).toEqual(false);
  });

  test("cached queue approvals identify the viewer regardless of login casing", async () => {
    // Given my approval is saved while other required reviews remain pending
    activity.approvers = ["Me", "other"];
    await inbox.refresh("requested");

    // When the queue is projected from its saved activity
    const pr = inbox.queue("requested").items[0];

    // Then the list can distinguish my approval from other approvals
    expect(pr.activity?.viewerHasApproved).toEqual(true);
  });

  test("cached approval flags are derived for the current server account", async () => {
    // Given a cache with the previous account's approval
    activity.approvers = ["me"];
    await inbox.refresh("requested");
    await inbox.drain();

    // When a different account reads the same saved queue
    inbox = new Inbox(
      storage,
      "different-account",
      { dashboard: async () => [row], dashboardActivity: async () => activity },
      () => now,
    );
    const pr = inbox.queue("requested").items[0];

    // Then the previous account's approval is not presented as personal approval
    expect(pr.activity?.viewerHasApproved).toEqual(false);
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
    expect(inbox.queue("requested").items[0].activity?.viewerHasApproved).toEqual(true);
  });

  test("the full-state save used by the UI clears my GitHub request before acknowledging Archive", async () => {
    // Given an outstanding request served through the normal inbox API
    await inbox.refresh("requested");
    const api = createApi({
      inbox,
      github: new GitHub(offlineGitHub, storage),
      workspaces: new Workspaces(storage),
      storage,
    });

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
        activity: { reviewRequested: false },
      },
    });
  });

  test("a removed review request remains in archived history after disappearing from discovery", async () => {
    // Given a requested PR whose search membership follows its outstanding request
    inbox = new Inbox(storage, "me", requestedSource(row, activity), () => now);
    await inbox.refresh("requested");

    // When archiving clears the request and discovery refreshes
    await inbox.save(id, { action: "archive" });
    await inbox.refresh("requested");

    // Then Biff retains the review in its archive
    expect(
      inbox
        .queue("requested")
        .items.filter((pr) => inboxMatches(pr, "archived", now))
        .map((pr) => pr.id),
    ).toEqual([id]);
  });

  test("a new review request unarchives the PR even without an intervening absent-request refresh", async () => {
    // Given an archived and snoozed PR after successful reviewer removal
    inbox = new Inbox(storage, "me", requestedSource(row, activity), () => now);
    await inbox.refresh("requested");
    await inbox.save(id, { action: "snooze" });
    await inbox.save(id, { action: "archive" });

    // When its author requests my review again before the next poll
    activity.reviewRequested = true;
    await inbox.refresh("requested");

    // Then the fresh request returns to active work instead of remaining snoozed or archived
    expect(inbox.queue("requested").items[0]).toMatchObject({
      personal: { archived: false, snoozeUntil: 0 },
      needsReview: true,
    });
  });

  test("a review re-request unarchives after a server restart", async () => {
    // Given a durable archive with an acknowledged absent GitHub request
    inbox = new Inbox(storage, "me", requestedSource(row, activity), () => now);
    await inbox.refresh("requested");
    await inbox.save(id, { action: "archive" });
    await inbox.drain();
    await storage.close();
    // And a new review request while Biff is stopped
    activity.reviewRequested = true;
    storage = new Storage(join(directory, "inbox.sqlite"));
    inbox = new Inbox(storage, "me", requestedSource(row, activity), () => now);

    // When the restarted service discovers the request
    await inbox.refresh("requested");

    // Then the saved absent-request baseline distinguishes it from the old request
    expect(inboxMatches(inbox.queue("requested").items[0], "todo", now)).toEqual(true);
  });

  test("new commits and replies do not wake an archive with a cleared review request", async () => {
    // Given an archived PR with no outstanding request
    inbox = new Inbox(storage, "me", requestedSource(row, activity), () => now);
    await inbox.refresh("requested");
    await inbox.save(id, { action: "archive" });
    // And new commits and discussion from the author
    activity.head = "b".repeat(40);
    activity.events.push({ key: "general:123", actor: "author", kind: "reply", at: "2026-10-27" });
    row.updatedAt = "2026-10-27T00:00:00Z";

    // When an explicit history refresh loads the newer activity
    await inbox.refresh("requested", true);

    // Then only a new review request can wake this archive
    expect(inboxMatches(inbox.queue("requested").items[0], "archived", now)).toEqual(true);
  });

  test("a discovery started before Archive cannot treat the old request as a re-request", async () => {
    // Given a held discovery snapshot containing the old outstanding request
    await inbox.refresh("requested");
    const held = Promise.withResolvers<PullRequestSummary[]>();
    const started = Promise.withResolvers<void>();
    const oldActivity = structuredClone(activity);
    const source = requestedSource(row, activity);
    inbox = new Inbox(
      storage,
      "me",
      {
        ...source,
        dashboard: () => {
          started.resolve();
          return held.promise;
        },
        dashboardActivity: async () => oldActivity,
      },
      () => now,
    );
    const refresh = inbox.refresh("requested");
    await started.promise;

    // When Archive completes before that discovery starts loading its old activity
    await inbox.save(id, { action: "archive" });
    held.resolve([row]);
    await refresh;

    // Then the stale request cannot undo the acknowledged archive
    expect(inbox.queue("requested").items[0]).toMatchObject({
      personal: { archived: true },
      activity: { reviewRequested: false },
    });
  });

  test("an activity fetch started before Archive cannot undo its removal receipt", async () => {
    // Given a held activity fetch containing my old request
    await inbox.refresh("requested");
    const held = Promise.withResolvers<PullActivity>();
    const started = Promise.withResolvers<void>();
    const oldActivity = structuredClone(activity);
    inbox = new Inbox(
      storage,
      "me",
      {
        ...requestedSource(row, activity),
        dashboardActivity: () => {
          started.resolve();
          return held.promise;
        },
      },
      () => now,
    );
    const refresh = inbox.refresh("requested");
    await started.promise;

    // When Archive succeeds before the old activity arrives
    await inbox.save(id, { action: "archive" });
    held.resolve(oldActivity);
    await refresh;

    // Then the old request cannot overwrite the absent-request baseline
    expect(inbox.queue("requested").items[0]).toMatchObject({
      personal: { archived: true },
      activity: { reviewRequested: false },
    });
  });

  test("failed reviewer removal leaves the last acknowledged inbox state intact", async () => {
    // Given a request I lack permission to remove
    await inbox.refresh("requested");
    inbox = new Inbox(
      storage,
      "me",
      requestedSource(row, activity, async () => {
        throw new Error("GitHub denied removal");
      }),
      () => now,
    );

    // When Archive fails
    await inbox.save(id, { action: "archive" }).catch(() => {});

    // Then the server has not claimed either the archive or the removal succeeded
    expect(inbox.queue("requested").items[0]).toMatchObject({
      personal: { archived: false },
      activity: { reviewRequested: true },
    });
  });

  test("a failed archive can be retried without poisoning later saves", async () => {
    // Given a temporary reviewer-removal failure
    await inbox.refresh("requested");
    let fail = true;
    inbox = new Inbox(
      storage,
      "me",
      requestedSource(row, activity, async () => {
        if (fail) throw new Error("GitHub unavailable");
      }),
      () => now,
    );
    await inbox.save(id, { action: "archive" }).catch(() => {});

    // When Retry succeeds
    fail = false;
    await inbox.save(id, { action: "archive" });

    // Then the successful attempt acknowledges the intended archive
    expect(inbox.queue("requested").items[0]).toMatchObject({
      personal: { archived: true },
      activity: { reviewRequested: false },
    });
  });

  test("archive then restore saves in order while GitHub removal is held", async () => {
    // Given a reviewer removal that has not completed
    await inbox.refresh("requested");
    const held = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    inbox = new Inbox(
      storage,
      "me",
      requestedSource(row, activity, () => {
        started.resolve();
        return held.promise;
      }),
      () => now,
    );
    const archive = inbox.save(id, { action: "archive" });
    await started.promise;

    // When a newer Restore intent arrives before Archive finishes
    const restore = inbox.save(id, { action: "restore" });
    held.resolve();
    await Promise.all([archive, restore]);

    // Then Restore wins without issuing a new GitHub review request
    expect(inbox.queue("requested").items[0]).toMatchObject({
      personal: { archived: false },
      activity: { reviewRequested: false },
    });
  });

  test("retrying an acknowledged archive does not remove a newly added review request", async () => {
    // Given a completed archive whose response may have been lost
    inbox = new Inbox(storage, "me", requestedSource(row, activity), () => now);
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
    inbox = new Inbox(storage, "me", requestedSource(row, activity), () => now);
    const pr = inbox.queue("requested").items[0];

    // Then the cached PR already identifies the pending re-review
    expect(pr.activity).toMatchObject({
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
    });

    // Then the old approval is retained but there is no pending re-review
    expect(inbox.queue("requested").items[0].activity).toMatchObject({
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
    expect(inbox.queue("requested").items[0].activity).toMatchObject({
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
    inbox = new Inbox(storage, "different-account", requestedSource(row, activity), () => now);
    const pr = inbox.queue("requested").items[0];

    // Then my earlier approval is not treated as that account's re-review
    expect(pr.activity?.viewerReReviewRequested).toEqual(false);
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
    inbox = new Inbox(storage, "me", requestedSource(row, activity), () => now);
    const pr = inbox.queue("requested").items[0];

    // Then the list can name the approver and distinguish my requested changes
    expect(pr.activity).toMatchObject({
      approvers: ["haislip"],
      changeRequesters: ["ME"],
      viewerRequestedChanges: true,
    });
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
    const pr = inbox.queue("requested").items[0];

    // Then the overall decision alone does not invent a request from me
    expect(pr.activity?.viewerRequestedChanges).toEqual(false);
  });
  test("daemon startup refreshes both queues without a browser request", async () => {
    // Given a daemon-owned inbox with no mounted dashboard
    const discovered: string[] = [];
    inbox = new Inbox(
      storage,
      "me",
      {
        dashboard: async (view) => {
          discovered.push(view);
          return [];
        },
        dashboardActivity: async () => activity,
      },
      () => now,
    );
    // When its background loop starts
    inbox.start();
    await inbox.stop();
    // Then both discovery queues have refreshed
    expect(discovered).toEqual(["authored", "requested"]);
  });

  test("recently checked completed PRs do not join every routine refresh", async () => {
    // Given a completed PR whose metadata was just refreshed
    await inbox.refresh("authored");
    storage.db.query("UPDATE inbox_tracked_prs SET state='MERGED' WHERE id=?").run(id);
    storage.db.query("UPDATE inbox_tracked_prs SET checked_at_ms=? WHERE id=?").run(now, id);
    // And discovery no longer returns it
    const fetched: string[] = [];
    inbox = new Inbox(
      storage,
      "me",
      {
        dashboard: async () => [],
        dashboardActivity: async () => activity,
        trackedPullRequests: async (ids) => {
          fetched.push(...ids);
          return [];
        },
      },
      () => now,
    );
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
          "INSERT INTO prs (id,number,title,url,repository,author,is_draft,updated_at) VALUES (?,?,?,?,?,?,0,?)",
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
        .query("INSERT INTO inbox_tracked_prs(id,view,state) VALUES (?,'authored','MERGED')")
        .run(`example/repo/${number}`);
    }
    const batches: string[][] = [];
    inbox = new Inbox(
      storage,
      "me",
      {
        dashboard: async () => [],
        dashboardActivity: async () => activity,
        trackedPullRequests: async (ids) => {
          batches.push(ids);
          return ids.map((id) => ({
            pr: { ...row, number: Number(id.split("/").at(-1)) },
            state: "MERGED" as const,
            view: "authored" as const,
          }));
        },
      },
      () => now,
    );
    // When successive routine cycles encounter all history due at once
    await inbox.refresh("authored", false, false);
    await inbox.refresh("authored", false, false);
    // Then later cycles advance to the remaining history rather than revisiting the first batch
    expect(batches.map((batch) => batch.length)).toEqual([25, 6]);
  });
});

/** Model a merged PR that no longer appears in discovery, with fresh copies of remote data. */
function closedSource(row: PullRequestSummary, activity: PullActivity, closedAt: number) {
  return {
    dashboard: async () => [],
    dashboardActivity: async () => structuredClone(activity),
    trackedPullRequests: async (): Promise<TrackedPullRequest[]> => [
      {
        pr: structuredClone(row),
        state: "MERGED",
        closedAt: new Date(closedAt).toISOString(),
        view: "requested",
      },
    ],
  };
}

/** Model request discovery separately from retained history, with optional held or failing removal. */
function requestedSource(
  row: PullRequestSummary,
  activity: PullActivity,
  remove?: () => Promise<void>,
) {
  return {
    dashboard: async () => (activity.reviewRequested ? [structuredClone(row)] : []),
    dashboardActivity: async () => structuredClone(activity),
    trackedPullRequests: async (): Promise<TrackedPullRequest[]> => [
      { pr: structuredClone(row), state: "OPEN", view: "requested" },
    ],
    async removeReviewRequest() {
      await remove?.();
      activity.reviewRequested = false;
    },
  };
}
