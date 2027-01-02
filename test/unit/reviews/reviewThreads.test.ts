import { reviewIdFor } from "../../support/reviewIds";
import { newReviewThread } from "../../support/reviewThreads";
import {
  readPendingReview,
  retirePublishedDraft,
} from "../../../src/server/reviews/pendingReviews";
import { updateDiscussion, readDiscussion } from "../../../src/server/reviews/reviewThreads";
import { findOrCreateLocalReview } from "../../../src/server/reviews/localReviews";
import { findOrCreateReview } from "../../../src/server/reviews/reviews";
import { followUpHunk, followUps, followUpThread } from "../../../src/server/reviews/followUps";
import { needsFollowUpDiff } from "../../../src/server/reviews/logicalHunks";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { Storage } from "../../../src/server/database/storage";
import { markedInlineBody } from "../../../src/server/github/publicationMarkers";
import { commitAt, FakeGitHub, type FakePullRequest } from "../../fakes/FakeGitHub";
import type { GitHubComment } from "../../../src/shared/reviews/githubComments";
import type { PendingReview } from "../../../src/shared/reviews/pendingReviews";
import { createApi } from "../../../src/server/daemon/api";
import { importConversation } from "../../../src/server/prs/conversationImport";
import { queryReviewMetadata } from "../../../src/server/stores/reviewStore";
import { commentHunks } from "../../../src/shared/reviews/commentHunks";
import { apiClient } from "../../support/apiClient";
import { testServices } from "../../support/testServices";
import type { Services } from "../../../src/server/daemon/services";
import type { ThreadSync } from "../../../src/server/reviews/threadAttachments";

const first = "a".repeat(40);
const second = "b".repeat(40);
const base = "c".repeat(40);
const id = "11111111-1111-4111-8111-111111111111";
const scope = "example/project/12";

describe("reviewThreads", () => {
  let directory: string;
  let storage: Storage;
  let github: FakeGitHub;
  let remote: FakePullRequest;
  let services: Services;
  let threadSync: ThreadSync;
  let holdPatch: Promise<void> | undefined;
  let patchStarted: (() => void) | undefined;
  let loseWriteResponse: boolean;

  beforeEach(async () => {
    directory = await mkdtemp("/tmp/opencode/biff-thread-anchors-");
    storage = new Storage(`${directory}/biff.sqlite`);
    holdPatch = undefined;
    patchStarted = undefined;
    loseWriteResponse = false;
    github = new FakeGitHub();
    // The same edit sits at line 10 on the first head and at line 40 on the second.
    remote = github.open(scope, {
      head: first,
      base,
      commits: [commitAt(first), commitAt(second)],
      comparisons: { [`${base}...${first}`]: patch(10), [`${base}...${second}`]: patch(40) },
    });
    holdGitHub();
    services = testServices(storage, github);
    threadSync = services.threadSync;
  });
  afterEach(async () => {
    await storage.close();
    await rm(directory, { recursive: true });
  });

  /** Let tests hold GitHub's diffs, or lose the answer to a write that GitHub accepted. */
  function holdGitHub() {
    const patchOf = github.patch.bind(github);
    const submit = github.submitReview.bind(github);
    const postInline = github.postInlineComment.bind(github);
    github.patch = async (...args) => {
      if (holdPatch) {
        patchStarted?.();
        await holdPatch;
      }
      return patchOf(...args);
    };
    github.submitReview = async (...args) => lose(await submit(...args));
    github.postInlineComment = async (...args) => lose(await postInline(...args));

    /** Lose one answer after GitHub accepted the write, when the test asked to. */
    function lose(answer: GitHubComment): GitHubComment {
      if (!loseWriteResponse) return answer;
      loseWriteResponse = false;
      throw new Error("Response lost after GitHub accepted the write");
    }
  }

  /** Count the reads of the PR from now on. */
  function countPullRequestReads(): { count: number } {
    const reads = { count: 0 };
    const read = github.pullRequest.bind(github);
    github.pullRequest = (...args) => {
      reads.count++;
      return read(...args);
    };
    return reads;
  }

  /** Set the PR's diff when its head is `head`. */
  function setPatch(head: string, text: string) {
    remote.comparisons[`${base}...${head}`] = text;
  }

  test("saved review text survives a storage restart without browser state", async () => {
    // Given a durable review comment and summary
    await threadSync.savePendingReview("example/project", 12, draft());

    // When the daemon's storage is reopened
    await storage.close();
    storage = new Storage(`${directory}/biff.sqlite`);
    const saved = await readPendingReview(storage, reviewIdFor(storage, scope));

    // Then the independent comment remains recoverable from the relational store
    expect(saved).toMatchObject({
      body: "A saved summary.",
      comments: [{ id, body: "Keep this comment.", line: 11, needsReanchoring: false }],
    });
  });

  test("a draft follows its logical hunk without replacing original anchor evidence", async () => {
    // Given a saved comment on the first head
    await threadSync.savePendingReview("example/project", 12, draft());
    // And the edit moved on a new head
    remote.activity.head = second;

    // When PR synchronization follows the hunk
    await threadSync.refresh("example/project", 12);
    const saved = await readPendingReview(storage, reviewIdFor(storage, scope));

    // Then the current attachment moved without changing the thread identity
    expect(saved.comments).toMatchObject([
      { id, line: 41, commitId: second, needsReanchoring: false },
    ]);
  });

  test("published GitHub threads follow in Biff without changing their remote identity", async () => {
    // Given a GitHub thread originally attached to the first head
    const inline = [comment()];
    await importInline(storage, threadSync, inline);
    // And GitHub now calls it outdated while its unchanged edit moved
    remote.activity.head = second;
    inline[0] = { ...inline[0], line: null };

    // When Biff refreshes its attachment
    await threadSync.refresh("example/project", 12);
    const attached = await threadSync.attach("example/project", 12, inline);

    // Then the original GitHub link and ID point at the new Biff location
    expect(attached).toMatchObject([
      {
        id: 42,
        html_url: "https://github.com/example/project/pull/12#discussion_r42",
        line: null,
        biffAttachment: { line: 41, commitId: second, matched: true },
      },
    ]);
  });

  test("reads the PR twice more to follow a push when the caller already read it", async () => {
    // Given a saved comment on the first head
    await threadSync.savePendingReview("example/project", 12, draft());
    // And a caller that read the PR after a push
    remote.changedFiles = 1;
    remote.activity.head = second;
    const known = await github.pullRequest("example/project", 12);
    const reads = countPullRequestReads();
    // When the threads follow that push
    await threadSync.refresh("example/project", 12, undefined, known);
    // Then Biff checks that the PR didn't move again before it moves the threads, and before it saves the hunks
    expect(reads.count).toEqual(2);
  });

  test("doesn't record an old head when the caller read the PR before a push", async () => {
    // Given a caller that read the PR before a push
    const outdated = await github.pullRequest("example/project", 12);
    remote.activity.head = second;
    // And Biff already followed that push
    await threadSync.savePendingReview("example/project", 12, draft());
    // When the caller refreshes the threads with its older read
    await threadSync.refresh("example/project", 12, undefined, outdated);
    // Then the review lists only the new head
    expect(queryReviewMetadata(storage.db, reviewIdFor(storage, scope)).prHeads).toEqual([second]);
  });

  test("follows a push that lands while Biff downloads sources to classify the hunks", async () => {
    // Given a PR that changes an import, so classifying its hunks downloads the file's source
    remote.changedFiles = 1;
    for (const [head, line] of [
      [first, 10],
      [second, 40],
    ] as const) {
      setPatch(head, importPatch(line));
      remote.files[head] = { "file.ts": 'import { b } from "b";\n' };
    }
    const inline = [{ ...comment(), path: "file.ts", line: 10, original_line: 10 }];
    // And the author pushes during that download
    const contents = github.contents.bind(github);
    github.contents = async (...args) => {
      const answer = await contents(...args);
      remote.activity.head = second;
      return answer;
    };
    // When Biff attaches a new GitHub thread
    await importInline(storage, threadSync, inline);
    const attached = await threadSync.attach("example/project", 12, inline);
    // Then the thread is on the new head
    expect(attached).toMatchObject([{ biffAttachment: { commitId: second, line: 40 } }]);
  });

  test("a changed edit remains in the review as needing re-anchoring", async () => {
    // Given a saved comment
    await threadSync.savePendingReview("example/project", 12, draft());
    // And its hunk's content changed
    remote.activity.head = second;
    setPatch(second, patch(40).replace("new second", "different second"));

    // When synchronizing the new comparison
    await threadSync.refresh("example/project", 12);
    const saved = await readPendingReview(storage, reviewIdFor(storage, scope));

    // Then no text is dropped or attached to the changed edit
    expect(saved.comments).toMatchObject([
      { id, body: "Keep this comment.", line: 11, needsReanchoring: true },
    ]);
  });

  test("a pending review cannot overwrite a private thread on the same review", async () => {
    // Given a private discussion with the same ID as the incoming comment
    await updateDiscussion(storage, scope, (discussion) => {
      discussion.threads.push(newReviewThread({ id, body: "Private question", commitId: first }));
    });
    // When a pending review tries to edit that thread
    const saving = threadSync.savePendingReview("example/project", 12, draft());
    // Then Biff rejects the save and keeps the private question
    await expect(saving).rejects.toThrow("Copy the text into a new review comment.");
    expect((await readDiscussion(storage, scope)).threads[0].messages[0].body).toEqual(
      "Private question",
    );
  });

  test("replaying the last save after publication keeps the draft empty", async () => {
    // Given a published review
    const original = { ...draft(), version: 7 };
    const sent = await threadSync.savePendingReview("example/project", 12, original);
    await submitReview(createApi(services), sent, crypto.randomUUID());
    // When the browser retries the same save
    const current = await threadSync.savePendingReview("example/project", 12, original);
    // Then the summary and comments stay empty
    expect(current).toMatchObject({ body: "", comments: [] });
  });

  test("publishing keeps a newer summary when another tab saves the same wording", async () => {
    // Given a saved summary
    const original = { ...draft(), version: 7, comments: [] };
    await threadSync.savePendingReview("example/project", 12, original);
    // And another tab saves the same wording before GitHub replies
    const submit = github.submitReview.bind(github);
    github.submitReview = async (...args) => {
      await threadSync.savePendingReview("example/project", 12, { ...original, version: 8 });
      return submit(...args);
    };
    // When Biff receives the receipt for the earlier submission
    await submitReview(createApi(services), original, crypto.randomUUID());
    // Then the newer summary remains pending
    expect(await readPendingReview(storage, reviewIdFor(storage, scope))).toMatchObject({
      version: 8,
      body: original.body,
    });
  });

  test("a save that arrives late cannot replace newer text", async () => {
    // Given a draft saved at time 1
    await threadSync.savePendingReview("example/project", 12, { ...draft(), version: 1 });
    // And a newer edit saved at time 3
    await threadSync.savePendingReview("example/project", 12, {
      ...draft(),
      body: "Newer summary.",
      version: 3,
    });

    // When an older save made at time 2 arrives last
    await threadSync.savePendingReview("example/project", 12, {
      ...draft(),
      body: "Older summary.",
      version: 2,
    });
    const current = await readPendingReview(storage, reviewIdFor(storage, scope));

    // Then the newer summary remains
    expect(current.body).toEqual("Newer summary.");
  });

  test("the newest save wins when two tabs edit one draft", async () => {
    // Given one tab saved a summary at time 1
    await threadSync.savePendingReview("example/project", 12, { ...draft(), version: 1 });

    // When another tab that read the same draft saves its own summary at time 2
    await threadSync.savePendingReview("example/project", 12, {
      ...draft(),
      body: "Other tab's summary.",
      version: 2,
    });
    const current = await readPendingReview(storage, reviewIdFor(storage, scope));

    // Then the later save is the draft
    expect(current.body).toEqual("Other tab's summary.");
  });

  test("manual re-anchoring appends evidence instead of erasing the first location", async () => {
    // Given a comment whose original edit was replaced
    const saved = await threadSync.savePendingReview("example/project", 12, draft());
    remote.activity.head = second;
    setPatch(second, patch(40).replace("new first", "different first"));

    // When the reviewer explicitly chooses its new line
    await threadSync.savePendingReview("example/project", 12, {
      ...saved,
      commitId: second,
      comments: [
        { ...saved.comments[0], commitId: second, baseCommitId: base, line: 41, reanchor: true },
      ],
    });

    // Then both original and explicitly chosen anchor evidence remain recorded
    expect(storage.db.query("SELECT commit_id,line FROM thread_anchors ORDER BY id").all()).toEqual(
      [
        { commit_id: first, line: 11 },
        { commit_id: second, line: 41 },
      ],
    );
  });

  test("retiring a published draft keeps newer edits from another tab", async () => {
    // Given an immutable review submission
    const sent = await threadSync.savePendingReview("example/project", 12, draft());
    // And another tab saved a newer edit before GitHub acknowledged it
    await threadSync.savePendingReview("example/project", 12, {
      ...sent,
      body: "Newer summary.",
      comments: [{ ...sent.comments[0], body: "Newer comment." }],
      version: 1,
    });

    // When the older submission succeeds
    retirePublishedDraft(storage.db, reviewIdFor(storage, scope), sent, 42);
    const current = await readPendingReview(storage, reviewIdFor(storage, scope));

    // Then the newer text remains in the draft, as the same comment
    expect(current).toMatchObject({
      body: "Newer summary.",
      comments: [{ id, body: "Newer comment." }],
    });
  });

  test("a standalone comment follows its unchanged hunk to the new head", async () => {
    // Given a draft on line 11 of the first head
    const sent = await threadSync.savePendingReview("example/project", 12, draft());
    // And the author moved the hunk from line 10 to line 40
    remote.activity.head = second;
    // When the reader posts the comment on its own
    await apiClient(createApi(services)).pr.postInlineComment.mutate({
      pr: { repo: "example/project", number: 12 },
      commitId: first,
      comment: sent.comments[0],
    });
    // Then GitHub puts the comment on the new line
    expect(remote.published.inline).toMatchObject([
      { line: 41, commit_id: second, body: markedInlineBody(sent.comments[0], id) },
    ]);
  });

  test("Biff rejects a changed head even when the review omits its base", async () => {
    // Given the client supplied the review's head but omitted its base
    const submission = { ...draft(), event: "COMMENT" as const };
    // And the author moved the edit in a new commit
    remote.activity.head = second;
    // When Biff prepares the whole review for GitHub
    const result = threadSync.prepareReview("example/project", 12, submission);
    // Then the reader must check the new head before submitting
    await expect(result).rejects.toThrow("review the latest changes before submitting");
  });

  test("a review keeps new comments as drafts when the head changes", async () => {
    // Given the author moved the edit after the reader wrote a comment
    remote.activity.head = second;
    // When the reader submits the unsaved review against the original head
    await submitReview(createApi(services), draft(), crypto.randomUUID()).catch((error) => {
      if (!error.message.includes("review the latest changes before submitting")) throw error;
    });
    // Then the comment stays in the pending review at its new location
    expect((await readPendingReview(storage, reviewIdFor(storage, scope))).comments).toMatchObject([
      { id, line: 41, commitId: second, body: "Keep this comment." },
    ]);
  });

  test("a review rejects a changed base even when the comment still matches", async () => {
    // Given a review of the first head against the original base
    const submission = { ...draft(), event: "COMMENT" as const, baseCommitId: base };
    // And the base advances without changing the diff
    remote.base = "d".repeat(40);
    remote.comparisons[`${remote.base}...${first}`] = patch(10);
    // When Biff prepares the review for GitHub
    const result = threadSync.prepareReview("example/project", 12, submission);
    // Then the reader must check the new comparison before submitting
    await expect(result).rejects.toThrow("review the latest changes before submitting");
  });

  test("a changed head during synchronization cannot install an obsolete attachment", async () => {
    // Given a saved first-head comment and a held second-head diff request
    await threadSync.savePendingReview("example/project", 12, draft());
    const held = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    remote.activity.head = second;
    holdPatch = held.promise;
    patchStarted = started.resolve;

    // When the head changes back before the fetched second-head diff is committed
    const pending = threadSync.refresh("example/project", 12);
    await started.promise;
    remote.activity.head = first;
    held.resolve();
    await pending;
    const saved = await readPendingReview(storage, reviewIdFor(storage, scope));

    // Then the obsolete second-head attachment was not installed
    expect(saved.comments).toMatchObject([{ id, line: 11, commitId: first }]);
  });

  test("automatic hunk following never replaces original anchor evidence", async () => {
    // Given an original anchor saved on the first head
    await threadSync.savePendingReview("example/project", 12, draft());
    const original = storage.db.query("SELECT * FROM thread_anchors").all();
    // And the edit moves on another head
    remote.activity.head = second;

    // When synchronization moves its current attachment
    await threadSync.refresh("example/project", 12);

    // Then its original anchor evidence is byte-for-byte unchanged
    expect(storage.db.query("SELECT * FROM thread_anchors").all()).toEqual(original);
  });

  test("review retry recovers remote success even after its hunk changes", async () => {
    // Given a saved draft and a response lost after GitHub accepts the review
    const sent = await threadSync.savePendingReview("example/project", 12, draft());
    const api = createApi(services);
    const submissionId = "22222222-2222-4222-8222-222222222222";
    loseWriteResponse = true;
    await submitReview(api, sent, submissionId).catch(() => undefined);
    // And the original hunk no longer matches
    remote.activity.head = second;
    setPatch(second, patch(40).replace("new first", "changed first"));

    // When the same submission is retried
    await submitReview(api, sent, submissionId);

    // Then remote success is recovered without another publication
    expect(remote.published.reviews.length).toEqual(1);
  });

  test("inline-comment retry recovers success before requiring its old anchor", async () => {
    // Given a durable line comment and a lost publication response
    const sent = await threadSync.savePendingReview("example/project", 12, draft());
    const api = createApi(services);
    const submissionId = "22222222-2222-4222-8222-222222222222";
    const body = { commitId: first, comment: sent.comments[0] };
    loseWriteResponse = true;
    await apiClient(api, "http://127.0.0.1")
      .pr.postInlineComment.mutate({
        pr: { repo: "example/project", number: 12 },
        ...body,
        submissionId: submissionId,
      })
      .catch(() => undefined);
    // And the hunk subsequently changes
    remote.activity.head = second;
    setPatch(second, patch(40).replace("new first", "changed first"));

    // When publication is retried with its original submission ID
    await apiClient(api, "http://127.0.0.1").pr.postInlineComment.mutate({
      pr: { repo: "example/project", number: 12 },
      ...body,
      submissionId: submissionId,
    });

    // Then the existing GitHub message is recovered rather than reposted
    expect(remote.published.inline.length).toEqual(1);
  });

  test("an imported publication receipt preserves newer unsent text as its own draft", async () => {
    // Given an older submission and a newer saved edit on the same thread
    const sent = await threadSync.savePendingReview("example/project", 12, draft());
    await threadSync.savePendingReview("example/project", 12, {
      ...sent,
      comments: [{ ...sent.comments[0], body: "Newer, still unsent." }],
    });
    // And GitHub returns the older text with its publication marker
    const published = { ...comment(), body: `Keep this comment.\n\n<!-- biff:${id}:${id} -->` };

    // When importing the receipt
    await importInline(storage, threadSync, [published]);
    const current = await readPendingReview(storage, reviewIdFor(storage, scope));

    // Then only the newer text remains an unsent comment
    expect(current.comments).toMatchObject([{ body: "Newer, still unsent." }]);
  });

  test("manual published-thread re-anchoring changes only Biff's evidence", async () => {
    // Given a published thread with a current Biff attachment
    await importInline(storage, threadSync, [comment()]);
    const attached = await threadSync.attach("example/project", 12, [comment()]);

    // When explicitly choosing another line within that hunk
    await threadSync.reanchor(
      "example/project",
      12,
      42,
      { path: "file.txt", side: "RIGHT", line: 10 },
      first,
      base,
      attached[0].biffAttachment!,
    );

    // Then GitHub receives no writes and retains its original coordinates
    expect(remote.published).toEqual({ comments: [], inline: [], reviews: [] });
  });

  test("discussion message identities and publication receipts survive restart", async () => {
    // Given a review with a published Biff thread
    await threadSync.savePendingReview("example/project", 12, draft());
    await updateDiscussion(storage, scope, (discussion) => {
      discussion.threads[0].messages[0].published = {
        pr: scope,
        id: 42,
        url: comment().html_url,
        publishedAt: "2026-10-26T00:00:00Z",
      };
    });
    const discussion = await readDiscussion(storage, scope);
    await storage.close();

    // When reopening the database
    storage = new Storage(`${directory}/biff.sqlite`);
    const restored = await readDiscussion(storage, scope);

    // Then the exact saved threads survive without needing the browser
    expect(restored.threads).toEqual(discussion.threads);
  });

  test("two comments on the same edit share one relational logical hunk", async () => {
    // Given two independently identified comments on different lines of one edit
    const source = draft();
    source.comments.push({
      ...source.comments[0],
      id: "33333333-3333-4333-8333-333333333333",
      line: 10,
      body: "Another line in this hunk.",
    });

    // When both comments are durably saved
    await threadSync.savePendingReview("example/project", 12, source);

    // Then both anchors reference one logical hunk, not duplicate per-comment hunk records
    expect(
      storage.db
        .query<{ count: number }, []>("SELECT count(DISTINCT hunk_id) AS count FROM thread_anchors")
        .get()?.count,
    ).toEqual(1);
  });

  test("thread anchors store independent offsets within their shared logical hunk", async () => {
    // Given comments on the second and first lines of one edit
    const source = draft();
    source.comments.push({
      ...source.comments[0],
      id: "33333333-3333-4333-8333-333333333333",
      line: 10,
      body: "Another line in this hunk.",
    });

    // When storing their hunk-relative anchors
    await threadSync.savePendingReview("example/project", 12, source);

    // Then each thread retains its own offset rather than sharing an absolute coordinate
    expect(storage.db.query("SELECT line_offset FROM thread_anchors ORDER BY id").all()).toEqual([
      { line_offset: 1 },
      { line_offset: 0 },
    ]);
  });

  test("replaying an acknowledged review cannot clear a newer identical summary", async () => {
    // Given an acknowledged review and another deliberately typed identical summary
    const sent = await threadSync.savePendingReview("example/project", 12, draft());
    retirePublishedDraft(storage.db, reviewIdFor(storage, scope), sent, 42);
    const empty = await readPendingReview(storage, reviewIdFor(storage, scope));
    await threadSync.savePendingReview("example/project", 12, { ...empty, body: sent.body });

    // When recovering the original review receipt again
    retirePublishedDraft(storage.db, reviewIdFor(storage, scope), sent, 42);
    const current = await readPendingReview(storage, reviewIdFor(storage, scope));

    // Then the later summary remains unsent
    expect(current.body).toEqual(sent.body);
  });

  test("separate publications originating from one draft retain independent GitHub attachments", async () => {
    // Given two GitHub roots which originated from successive immutable submissions of one draft
    await threadSync.savePendingReview("example/project", 12, draft());
    const original = { ...comment(), body: `Keep this comment.\n\n<!-- biff:${id}:${id} -->` };
    const later = {
      ...comment(),
      id: 43,
      body: `A later submitted edit.\n\n<!-- biff:${id}:${id} -->`,
    };
    await importInline(storage, threadSync, [original, later]);
    // And their unchanged hunk moves
    remote.activity.head = second;

    // When synchronizing and reading both published roots again
    await threadSync.refresh("example/project", 12);
    await importInline(storage, threadSync, [original, later]);
    const attached = await threadSync.attach("example/project", 12, [original, later]);

    // Then neither publication overwrites the other's stable remote identity or Biff location
    expect(attached).toMatchObject([
      { id: 42, biffAttachment: { line: 41, matched: true } },
      { id: 43, biffAttachment: { line: 41, matched: true } },
    ]);
  });
  test("a PR refresh observes flagged hunks even without any comment threads", async () => {
    // Given a local-only flag sharing the PR's review identity
    const identity = await findOrCreateReview(storage, scope);
    const local = `jj/workingCopy/${identity.id}`;
    storage.db.query("INSERT INTO review_aliases VALUES (?,?)").run(local, identity.id);
    const [hunk] = (await commentHunks(patch(10))).hunks;
    await followUpHunk(storage, reviewIdFor(storage, local), "local", hunk, first, true);
    remote.changedFiles = 1;

    // When the full current PR comparison is refreshed
    await threadSync.refresh("example/project", 12);

    // Then the PR list can expose the same flagged edit
    expect(followUps(storage, reviewIdFor(storage, scope), "pr")).toMatchObject([
      { type: "hunk", source: "pr", head: first, hash: hunk.hash },
    ]);
  });

  test("an incomplete PR comparison cannot clear a flagged hunk", async () => {
    // Given a flagged edit and a remote response missing one advertised file
    const [hunk] = (await commentHunks(patch(10))).hunks;
    await followUpHunk(storage, reviewIdFor(storage, scope), "pr", hunk, first, true);
    remote.activity.head = second;
    remote.changedFiles = 2;
    setPatch(second, patch(40).replaceAll("new", "different"));

    // When attachment sync receives that truncated comparison
    await threadSync.refresh("example/project", 12);

    // Then the flag and observation remain pending a complete comparison
    expect(followUps(storage, reviewIdFor(storage, scope), "pr")).toMatchObject([{ head: first }]);
    expect(needsFollowUpDiff(storage, reviewIdFor(storage, scope), second)).toEqual(true);
  });

  test("hydrating a follow-up placeholder keeps the flag on the imported thread", async () => {
    // Given preserved GitHub follow-up evidence without a cached message
    await followUpThread(
      storage,
      reviewIdFor(storage, scope),
      "pr",
      {
        type: "thread",
        id: "github:42",
        label: "Old label",
        location: { path: "file.txt", side: "RIGHT", line: 11 },
      },
      true,
    );
    const before = storage.db.query<{ id: string }, []>("SELECT id FROM review_threads").get()!;

    // When GitHub supplies the actual root and the attachment is refreshed
    await importInline(storage, threadSync, [comment()]);

    // Then the same thread owns the flag and the current message label
    expect(storage.db.query("SELECT id,follow_up FROM review_threads").all()).toEqual([
      { id: before.id, follow_up: 1 },
    ]);
    expect(followUps(storage, reviewIdFor(storage, scope), "pr")).toMatchObject([
      { id: "github:42", label: comment().body },
    ]);
  });
  test("opening a complete untouched PR registers text and metadata units", async () => {
    // Given a PR with a text edit and an executable-bit change, but no Biff interactions
    remote.changedFiles = 1;
    setPatch(
      first,
      patch(10).replace("--- a/file.txt", "old mode 100644\nnew mode 100755\n--- a/file.txt"),
    );

    // When the full review is loaded and processed
    const review = await github.pullRequestDiff("example/project", 12, "all");
    await threadSync.refresh("example/project", 12, review);

    // Then both kinds of review unit are present and unapproved
    expect(
      storage.db
        .query("SELECT path,kind,pr_head,reviewed_at FROM logical_hunks ORDER BY kind")
        .all(),
    ).toEqual([
      { path: "file.txt", kind: "", pr_head: first, reviewed_at: null },
      { path: "file.txt", kind: "metadata", pr_head: first, reviewed_at: null },
    ]);
  });
  test("unavailable historical diffs cannot prevent durable comment admission", async () => {
    // Given a stale browser whose historical comparison is unavailable
    remote.activity.head = second;
    delete remote.comparisons[`${base}...${first}`];

    // When saving its comment
    await threadSync.savePendingReview("example/project", 12, draft());

    // Then its text remains recoverable from the backend
    expect((await readPendingReview(storage, reviewIdFor(storage, scope))).comments).toMatchObject([
      { id, body: "Keep this comment.", needsReanchoring: true },
    ]);
  });

  test("direct inline publication retains an unrepairable comment without a prior draft save", async () => {
    // Given a new comment composed before its selected code changed
    remote.activity.head = second;
    setPatch(second, patch(40).replace("new second", "different second"));
    const api = createApi(services);

    // When publication cannot locate the original code
    await apiClient(api, "http://127.0.0.1")
      .pr.postInlineComment.mutate({
        pr: { repo: "example/project", number: 12 },
        commitId: first,
        comment: draft().comments[0],
      })
      .catch(() => undefined);

    // Then the backend still exposes the pending comment for recovery
    expect((await readPendingReview(storage, reviewIdFor(storage, scope))).comments).toMatchObject([
      { id, body: "Keep this comment.", needsReanchoring: true },
    ]);
  });
  test("comment text is durable while GitHub comparison reads are held", async () => {
    // Given an unavailable GitHub comparison response
    const held = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    holdPatch = held.promise;
    patchStarted = started.resolve;

    // When draft admission starts refreshing its anchor
    const saving = threadSync.savePendingReview("example/project", 12, draft());
    await started.promise;
    try {
      // Then an independent backend read already contains the comment
      expect(
        (await readPendingReview(storage, reviewIdFor(storage, scope))).comments,
      ).toMatchObject([{ id, body: "Keep this comment." }]);
    } finally {
      held.resolve();
      await saving;
    }
  });
  test("linking a local review during attachment sync saves the comparison on the surviving identity", async () => {
    // Given a PR synchronization paused while fetching its comparison
    const [hunk] = (await commentHunks(patch(10))).hunks;
    await followUpHunk(storage, reviewIdFor(storage, scope), "pr", hunk, first, true);
    const held = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    holdPatch = held.promise;
    patchStarted = started.resolve;
    const syncing = threadSync.refresh("example/project", 12);
    await started.promise;

    // When the same commit links a local review before GitHub responds
    const revision = {
      commit_id: first,
      change_id: "k".repeat(32),
      description: "Local feature",
      author: {
        name: "Reviewer",
        email: "reviewer@example.com",
        timestamp: "2026-10-30T12:00:00Z",
      },
    };
    const local = await findOrCreateLocalReview(storage, {
      workingCopy: { id: "workingCopy", name: "project", path: "/project" },
      revisions: [revision],
      selected: revision,
      patch: patch(10),
      bookmark: "feature",
    });
    held.resolve();
    await syncing;

    // Then the synchronization cursor references the surviving review, not its deleted predecessor
    expect(
      storage.db.query("SELECT review_id,head,base FROM thread_attachment_heads").all(),
    ).toEqual([{ review_id: local.id, head: first, base }]);
  });

  test("a lost post from an older browser cannot repeat in the pending review", async () => {
    // Given an older browser sends a separate submission ID for an existing pending comment
    const sent = await threadSync.savePendingReview("example/project", 12, draft());
    const api = createApi(services);
    // And GitHub accepts the post but loses its response
    loseWriteResponse = true;
    await apiClient(api)
      .pr.postInlineComment.mutate({
        pr: { repo: "example/project", number: 12 },
        commitId: first,
        comment: sent.comments[0],
        submissionId: crypto.randomUUID(),
      })
      .catch(() => {});
    // When the reader also submits the review
    await submitReview(api, sent, crypto.randomUUID()).catch(() => {});
    // Then GitHub has one copy of the inline comment
    expect(remote.published.inline).toHaveLength(1);
  });

  test("retrying a legacy submission finds the original receipt after a GitHub edit", async () => {
    // Given an older server published a comment under a separate submission ID
    const sent = await threadSync.savePendingReview("example/project", 12, draft());
    const submissionId = crypto.randomUUID();
    const published = await github.postInlineComment(
      "example/project",
      12,
      first,
      sent.comments[0],
      submissionId,
    );
    // And the reader edited the published text before retrying
    await github.editOwnComment(
      "example/project",
      12,
      published.id,
      "inline",
      "Revised on GitHub.",
    );
    // When the older browser retries the same post
    const receipt = await apiClient(createApi(services)).pr.postInlineComment.mutate({
      pr: { repo: "example/project", number: 12 },
      commitId: first,
      comment: sent.comments[0],
      submissionId,
    });
    // Then the original GitHub receipt acknowledges the retry
    expect(receipt.id).toEqual(published.id);
  });

  test("a fresh immediate post checks GitHub for its receipt once", async () => {
    // Given a pending comment with no previous publication
    const sent = await threadSync.savePendingReview("example/project", 12, draft());
    const lookup = github.findPublishedComment.bind(github);
    let reads = 0;
    github.findPublishedComment = async (...args) => {
      reads++;
      return lookup(...args);
    };
    // When the reader posts the comment from the diff
    await apiClient(createApi(services)).pr.postInlineComment.mutate({
      pr: { repo: "example/project", number: 12 },
      commitId: first,
      comment: sent.comments[0],
      submissionId: sent.comments[0].id,
    });
    // Then preparing the current anchor does not require a second scan of the PR
    expect(reads).toEqual(1);
  });

  test("a recovered legacy receipt clears the submitted draft after a GitHub edit", async () => {
    // Given GitHub accepted an older browser's post with a separate submission ID
    const sent = await threadSync.savePendingReview("example/project", 12, draft());
    const submissionId = crypto.randomUUID();
    const published = await github.postInlineComment(
      "example/project",
      12,
      first,
      sent.comments[0],
      submissionId,
    );
    // And the reader edited the published text
    await github.editOwnComment(
      "example/project",
      12,
      published.id,
      "inline",
      "Revised on GitHub.",
    );
    // And a refresh already imported the comment under the separate submission ID
    await importInline(storage, threadSync, remote.published.inline);
    // When the original post is retried
    const api = apiClient(createApi(services));
    const pr = { repo: "example/project", number: 12 };
    await api.pr.postInlineComment.mutate({
      pr,
      commitId: first,
      comment: sent.comments[0],
      submissionId,
    });
    // Then the original draft is no longer waiting to be sent
    expect((await api.pr.pendingReview.query({ pr })).comments).toEqual([]);
  });

  test("a review without a submission ID cannot repeat an immediate post after restart", async () => {
    // Given GitHub already accepted this pending comment before the current server started
    const sent = await threadSync.savePendingReview("example/project", 12, draft());
    await github.postInlineComment("example/project", 12, first, sent.comments[0], id);
    // When an older client submits the same comment without a review ID
    await apiClient(createApi(services))
      .pr.submitReview.mutate({
        pr: { repo: "example/project", number: 12 },
        ...sent,
        event: "COMMENT",
      })
      .catch(() => undefined);
    // Then GitHub still has only the original post
    expect(remote.published.inline).toHaveLength(1);
  });

  test("a fresh review checks GitHub for its receipt once", async () => {
    // Given a pending review with one inline comment
    const sent = await threadSync.savePendingReview("example/project", 12, draft());
    const lookup = github.findSubmittedReview.bind(github);
    let reads = 0;
    github.findSubmittedReview = async (...args) => {
      reads++;
      return lookup(...args);
    };
    // When the reader submits the review
    await submitReview(createApi(services), sent, crypto.randomUUID());
    // Then preparing the anchors does not require a second scan
    expect(reads).toEqual(1);
  });

  test("an imported legacy post leaves a later pending edit intact on retry", async () => {
    // Given a refresh imported a post with an older browser's separate submission ID
    const sent = await threadSync.savePendingReview("example/project", 12, draft());
    const submissionId = crypto.randomUUID();
    await github.postInlineComment("example/project", 12, first, sent.comments[0], submissionId);
    await importInline(storage, threadSync, remote.published.inline);
    // And a second tab saved new wording
    await threadSync.savePendingReview("example/project", 12, {
      ...sent,
      comments: [{ ...sent.comments[0], body: "New wording." }],
    });
    // When the first tab retries its post
    const api = apiClient(createApi(services));
    const pr = { repo: "example/project", number: 12 };
    await api.pr.postInlineComment.mutate({
      pr,
      commitId: first,
      comment: sent.comments[0],
      submissionId,
    });
    // Then only the new wording remains pending
    expect((await api.pr.pendingReview.query({ pr })).comments).toMatchObject([
      { body: "New wording." },
    ]);
  });

  test("Biff can prepare a review when its saved diff is still current", async () => {
    // Given Biff saved the PR's diff when it located a saved comment
    remote.changedFiles = 1;
    const sent = await threadSync.savePendingReview("example/project", 12, draft());
    // And GitHub stops serving diffs
    github.fail("patch", "Read diff: gh: HTTP 502");
    github.fail("pullRequestDiff", "Read diff: gh: HTTP 502");
    // When the reader submits the review on the same head and base
    const review = await threadSync.prepareReview("example/project", 12, {
      ...sent,
      event: "COMMENT",
    });
    // Then Biff can still place the comment on the reviewed line
    expect(review.comments).toMatchObject([{ id, line: 11, commitId: first }]);
  });

  test("a failed diff read reports why the review could not be prepared", async () => {
    // Given a saved comment on a PR whose diff Biff couldn't save, because GitHub didn't count its files
    const sent = await threadSync.savePendingReview("example/project", 12, draft());
    const restarted = testServices(storage, github);
    // And GitHub cannot supply the diff
    github.fail("patch", "Read diff: gh: HTTP 502");
    // When the reader tries to submit the review
    const result = submitReview(createApi(restarted), sent, crypto.randomUUID());
    // Then the error identifies the failed read before publication
    await expect(result).rejects.toThrow("Read diff: gh: HTTP 502");
  });
});

/** Keep coordinates explicit so original and current attachment evidence can be compared. */
function draft(): PendingReview {
  return {
    version: 0,
    commitId: first,
    body: "A saved summary.",
    comments: [
      {
        id,
        path: "file.txt",
        line: 11,
        side: "RIGHT",
        body: "Keep this comment.",
        commitId: first,
        baseCommitId: base,
      },
    ],
  };
}

/** A published root can become outdated on GitHub without losing its original source evidence. */
function comment(): GitHubComment {
  return {
    id: 42,
    body: "A published question.",
    path: "file.txt",
    line: 11,
    original_line: 11,
    side: "RIGHT",
    commit_id: first,
    original_commit_id: first,
    user: { login: "someone" },
    html_url: "https://github.com/example/project/pull/12#discussion_r42",
  };
}

/** Exact text is identical across heads; only its file coordinates change. */
function patch(line: number): string {
  return `diff --git a/file.txt b/file.txt\n--- a/file.txt\n+++ b/file.txt\n@@ -${line},2 +${line},2 @@\n-old first\n-old second\n+new first\n+new second\n`;
}

/** A diff whose hunk at `line` changes an import in `file.ts`. */
function importPatch(line: number): string {
  return `diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -${line},1 +${line},1 @@\n-import { a } from "a";\n+import { b } from "b";\n`;
}

/** Import inline comments the way a conversation refresh does, then refresh their attachments. */
async function importInline(storage: Storage, threadSync: ThreadSync, inline: GitHubComment[]) {
  importConversation(storage.db, scope, { comments: [], inline, reviews: [] }, Date.now());
  await threadSync.refresh("example/project", 12);
}

/** Submit a retryable review through the HTTP boundary, never against real GitHub. */
function submitReview(
  api: ReturnType<typeof createApi>,
  draft: PendingReview,
  submissionId: string,
) {
  return apiClient(api, "http://127.0.0.1").pr.submitReview.mutate({
    pr: { repo: "example/project", number: 12 },
    ...draft,
    event: "COMMENT",
    submissionId,
  });
}
