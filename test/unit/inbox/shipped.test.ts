import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { Inbox } from "../../../src/server/inbox/inbox";
import { PullRequestReads } from "../../../src/server/pullRequests/pullRequestReads";
import { Storage } from "../../../src/server/database/storage";
import { followUpHunk } from "../../../src/server/progress/followUps";
import { inboxMatches, type InboxPR } from "../../../src/shared/inbox/inbox";
import type { PullRequestSummary } from "../../../src/shared/pullRequests/pullRequests";
import {
  FakeGitHub,
  type FakeActivity,
  type FakePullRequest,
  idleCheckouts,
  idleThreadSync,
} from "../../fakes/FakeGitHub";
import { reviewIdFor } from "../../support/reviewIds";

const day = 86_400_000;
const flaggedHunk = {
  path: "file.ts",
  hash: "a".repeat(64),
  oldLine: 1,
  newLine: 1,
  duplicate: false,
};

describe("shipped", () => {
  let directory: string;
  let inbox: Inbox;
  let storage: Storage;
  let now: number;
  let activity: FakeActivity;
  let source: FakeGitHub;
  let onGitHub: FakePullRequest;
  const id = "example/repo/1";
  const row: PullRequestSummary = {
    number: 1,
    title: "A PR",
    url: "https://github.com/example/repo/pull/1",
    repository: { nameWithOwner: "example/repo" },
    author: { login: "author" },
    isDraft: false,
    updatedAt: "2026-10-18T00:00:00Z",
  };

  beforeEach(async () => {
    directory = await mkdtemp("/tmp/opencode/biff-shipped-");
    now = 1_800_000_000_000;
    activity = {
      head: "a".repeat(40),
      reviewRequested: true,
      reviewDecision: "REVIEW_REQUIRED",
      checks: "Passing",
      events: [],
    };
    storage = new Storage(join(directory, "inbox.sqlite"));
    source = new FakeGitHub();
    source.now = () => now;
    onGitHub = source.add(structuredClone(row), activity);
    inbox = new Inbox(storage, "me", source, idleThreadSync, idleCheckouts, () => now);
  });
  afterEach(async () => {
    await inbox.drain();
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  test("a PR that merges while it requests my review is Shipped", async () => {
    // Given a PR that requests my review
    await inbox.refresh("requested");
    // When it merges
    await completeOnGitHub("MERGED");
    // Then it is Shipped
    expect(inboxMatches(listed(), "shipped", now)).toEqual(true);
  });

  test("a PR that closes without merging while it requests my review isn't Shipped", async () => {
    // Given a PR that requests my review
    await inbox.refresh("requested");
    // When it closes without merging
    await completeOnGitHub("CLOSED");
    // Then it isn't Shipped
    expect(inboxMatches(listed(), "shipped", now)).toEqual(false);
  });

  test("a PR I reviewed before it merged isn't Shipped", async () => {
    // Given a PR that requests my review
    await inbox.refresh("requested");
    // And my review removed the request
    activity.reviewRequested = false;
    await inbox.refresh("requested");
    // When it merges
    await completeOnGitHub("MERGED");
    // Then it isn't Shipped
    expect(inboxMatches(listed(), "shipped", now)).toEqual(false);
  });

  test("a PR I archived before it merged isn't Shipped", async () => {
    // Given a PR that requests my review
    await inbox.refresh("requested");
    // And I archived it, which removed the request
    await inbox.save(id, { action: "archive" });
    // When it merges and I restore it
    await completeOnGitHub("MERGED");
    inbox.act(id, { action: "restore" });
    // Then it isn't Shipped
    expect(inboxMatches(listed(), "shipped", now)).toEqual(false);
  });

  test("a PR stays Shipped when GitHub drops my request as it merges", async () => {
    // Given a PR that requests my review
    await inbox.refresh("requested");
    // When it merges, and GitHub no longer reports the request
    activity.reviewRequested = false;
    await completeOnGitHub("MERGED");
    // Then it is Shipped, because the last open poll saw the request
    expect(inboxMatches(listed(), "shipped", now)).toEqual(true);
  });

  test("a PR that merges with my open follow-ups is Shipped with them", async () => {
    // Given a PR I reviewed, so it no longer requests my review
    await inbox.refresh("requested");
    activity.reviewRequested = false;
    await inbox.refresh("requested");
    // And I flagged a follow-up
    await followUpHunk(storage, reviewIdFor(storage, id), "pr", flaggedHunk, "head", true);
    // When it merges
    await completeOnGitHub("MERGED");
    // Then it is Shipped with that follow-up
    expect(listed().shipped).toEqual({ missedRequest: false, missedFollowUps: 1 });
  });

  test("a Shipped PR leaves Shipped a week after it merged", async () => {
    // Given a PR that merged while it requested my review
    await inbox.refresh("requested");
    await completeOnGitHub("MERGED");
    // When a week passes
    now += 7 * day;
    // Then it is no longer Shipped
    expect(inboxMatches(listed(), "shipped", now)).toEqual(false);
  });

  test("a Shipped PR leaves Shipped when I review it after the merge", async () => {
    // Given a PR that merged while it requested my review
    await inbox.refresh("requested");
    await completeOnGitHub("MERGED");
    // When I submit a Comment review an hour later
    now += 3_600_000;
    inbox.recordReview(id, {
      id: 50,
      user: { login: "me" },
      body: "Looked after the fact",
      html_url: `${row.url}#pullrequestreview-50`,
      state: "COMMENTED",
      submitted_at: new Date(now).toISOString(),
    });
    // Then it is no longer Shipped
    expect(inboxMatches(listed(), "shipped", now)).toEqual(false);
  });

  test("my approval before a re-request doesn't archive a Shipped PR early", async () => {
    // Given a PR I approved, which then requested my review again
    activity.approvers = ["me"];
    await inbox.refresh("requested");
    // When it merges
    await completeOnGitHub("MERGED");
    // Then it isn't archived, so it stays Shipped
    expect(inboxMatches(listed(), "archived", now)).toEqual(false);
  });

  test("a PR the PR page sees merge before the inbox does is still Shipped", async () => {
    // Given a PR that requests my review
    await inbox.refresh("requested");
    // And it merged, and I opened it before the inbox refreshed
    onGitHub.state = "MERGED";
    onGitHub.closedAt = new Date(now).toISOString();
    onGitHub.discoverable = false;
    await new PullRequestReads(
      storage,
      "me",
      source,
      idleThreadSync,
      idleCheckouts,
      () => now,
    ).refresh("example/repo", 1);
    // When the inbox refreshes
    await inbox.refresh("requested");
    // Then it is Shipped
    expect(inboxMatches(listed(), "shipped", now)).toEqual(true);
  });

  /** GitHub completes the PR now, its search no longer finds it, and the inbox refreshes. */
  async function completeOnGitHub(state: "MERGED" | "CLOSED") {
    onGitHub.state = state;
    onGitHub.closedAt = new Date(now).toISOString();
    onGitHub.discoverable = false;
    await inbox.refresh("requested");
  }

  /** The one PR as Needs Review lists it. */
  function listed(): InboxPR {
    return inbox.list("requested").prs[0];
  }
});
