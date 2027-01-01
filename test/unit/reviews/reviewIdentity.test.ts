import { reviewIdFor } from "../../support/reviewIds";
import { commitAt, FakeGitHub } from "../../fakes/FakeGitHub";
import { findOrCreateLocalReview } from "../../../src/server/reviews/localReviews";
import { prepareLocalReview } from "../../../src/server/reviews/prepareLocalReview";
import { recordPullRequest, findOrCreateReview } from "../../../src/server/reviews/reviews";
import { commentReadsByAlias } from "../../../src/server/reviews/reviewCommentReads";
import { queryReviewMetadata } from "../../../src/server/stores/reviewStore";
import { queryLogicalHunks } from "../../../src/server/stores/logicalHunkStore";
import { hunkApprovals } from "../../../src/server/reviews/logicalHunks";
import { reviewReconciliation } from "../../../src/server/reviews/reconciliationJobs";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createApi } from "../../../src/server/daemon/api";
import { runCommand } from "../../../src/server/daemon/commands";
import { WorkingCopies } from "../../../src/server/workingCopies/workingCopies";
import { Storage } from "../../../src/server/database/storage";
import type { LocalSnapshot } from "../../../src/shared/workingCopies/workingCopies";
import { identifyHunks } from "../../../src/shared/diffs/hunkIdentity";
import { parsePatch } from "../../../src/client/viewer/patches";
import { createCaller } from "../../../src/server/trpc/router";
import { apiClient } from "../../support/apiClient";
import { stopServices, type Services } from "../../../src/server/daemon/services";
import { testServices } from "../../support/testServices";

describe("reviewIdentity", () => {
  let directory: string;
  let storage: Storage;
  let workingCopies: WorkingCopies;
  let services: Services;
  let github: FakeGitHub;
  let api: ReturnType<typeof createApi>;
  let id: string;
  let remote: LocalSnapshot;
  let state: string;
  let targetTip: string | undefined;
  const pullRequest = { repo: "example/project", number: 12 };

  beforeEach(async () => {
    directory = await mkdtemp("/tmp/opencode/biff-identity-");
    await jj("git", "init");
    await writeFile(`${directory}/file.ts`, "before();\n");
    await jj("bookmark", "create", "main");
    await jj("config", "set", "--repo", 'revset-aliases."trunk()"', "main");
    await jj("new");
    await writeFile(`${directory}/file.ts`, "after();\n");
    await jj("bookmark", "create", "feature");
    storage = new Storage(`${directory}/.jj/biff.sqlite`);
    github = new FakeGitHub();
    github.open("example/project/12");
    // Serve file contents from the real repository, as GitHub would after a push.
    github.readFile = (sha, path) =>
      runCommand(["jj", "file", "show", "-r", sha, path], { cwd: directory }).catch(
        () => undefined,
      );
    services = testServices(storage, github);
    workingCopies = services.workingCopies;
    id = (await workingCopies.add(directory)).id;
    remote = await workingCopies.bookmarkSnapshot(id, "feature");
    state = "open";
    targetTip = undefined;
    api = createApi(services);
  });

  afterEach(async () => {
    await stopServices(services);
    await rm(directory, { recursive: true, force: true });
  });

  /**
   * Copy the pushed snapshot into the fake PR: its commits, diff and head, state and base.
   *
   * `targetTip` is the base branch's new tip, after the branch moved past the merge base.
   */
  function syncGitHub() {
    const pr = github.pr("example/project/12");
    pr.activity.head = remote.selected.commit_id;
    pr.base = targetTip ?? remote.base!.commit_id;
    pr.mergeBase = remote.base!.commit_id;
    pr.state = state === "open" ? "OPEN" : "CLOSED";
    pr.changedFiles = [...remote.patch.matchAll(/^diff --git a\/\S+ b\/(\S+)$/gm)].length;
    pr.commits = remote.revisions.map((revision) => commitAt(revision.commit_id));
    pr.patch = remote.patch;
  }

  /** Run JJ in the disposable repository. */
  function jj(...args: string[]) {
    return runCommand(["jj", ...args], { cwd: directory });
  }

  /** Open the bookmark's combined review through normal routing. */
  function local(): Promise<LocalSnapshot> {
    return client().workingCopies.openDiff.query({ id: id, bookmark: "feature" });
  }

  /** Sync GitHub, then return the browser's typed client, which sends HTTP requests to the API. */
  function client() {
    syncGitHub();
    return apiClient(api);
  }

  /** Call typed procedures with this test's real services, after syncing GitHub. */
  function caller() {
    syncGitHub();
    return createCaller(services);
  }

  /** Name a snapshot's local review for typed procedures. */
  function localRef(snapshot: LocalSnapshot) {
    return { workingCopy: id, id: snapshot.reviewKey! };
  }

  test("opening a PR discovers local marks by exact commit ID", async () => {
    // Given a locally reviewed edit before the PR is linked
    const snapshot = await local();
    const [hunk] = await identifyHunks(parsePatch(snapshot.patch));
    await caller().review.saveApprovals({
      review: localRef(snapshot),
      head: snapshot.selected.commit_id,
      changes: [{ identity: hunk, reviewed: true }],
    });

    // When its exact pushed commit is opened as a PR
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });
    const records = await caller().review.approvals({ review: pullRequest });

    // Then the PR sees the local approval
    expect(records.map((record) => record.hash)).toEqual([hunk.hash]);
  });

  test("an unmark through the PR stays removed locally after restart and rediscovery", async () => {
    // Given shared progress
    const snapshot = await local();
    const [hunk] = await identifyHunks(parsePatch(snapshot.patch));
    await caller().review.saveApprovals({
      review: localRef(snapshot),
      head: snapshot.selected.commit_id,
      changes: [{ identity: hunk, reviewed: true }],
    });
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });

    // When the PR removes the approval and the daemon restarts
    await caller().review.saveApprovals({
      review: pullRequest,
      head: snapshot.selected.commit_id,
      changes: [{ identity: hunk, reviewed: false }],
    });
    await stopServices(services);
    storage = new Storage(`${directory}/.jj/biff.sqlite`);
    services = testServices(storage, github);
    await recordPullRequest(storage, "example/project/12", [snapshot.selected.commit_id]);

    // Then no legacy copy restores the mark
    expect(
      await hunkApprovals(storage, reviewIdFor(storage, `jj/${id}/${snapshot.reviewKey}`)),
    ).toEqual([]);
  });

  test("patch equality cannot establish a link without an exact commit ID", async () => {
    // Given a recorded local snapshot with identical content but a different commit version
    const snapshot = await local();
    const [hunk] = await identifyHunks(parsePatch(snapshot.patch));
    await caller().review.saveApprovals({
      review: localRef(snapshot),
      head: snapshot.selected.commit_id,
      changes: [{ identity: hunk, reviewed: true }],
    });
    remote = {
      ...remote,
      selected: { ...remote.selected, commit_id: "a".repeat(40) },
      revisions: remote.revisions.map((revision) => ({ ...revision, commit_id: "a".repeat(40) })),
    };

    // When opening a PR with the same patch and no shared commit identity
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });

    // Then exact identity is required even though the patch is identical
    expect(await caller().review.approvals({ review: pullRequest })).toEqual([]);
  });

  test("historical recorded commit IDs can establish a link after a local amendment", async () => {
    // Given a pushed snapshot recorded before local changes
    const snapshot = await local();
    await writeFile(`${directory}/file.ts`, "newer();\n");
    await local();

    // When opening the PR that still contains the older snapshot
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });
    const identity = await caller().review.findOrCreate({ review: pullRequest });

    // Then the stable JJ change keeps the same logical review
    expect(identity.id).toBe(snapshot.identity!.id);
  });

  test("closed PRs end the review even when the bookmark still points to the same commit", async () => {
    // Given a linked and reviewed bookmark
    const snapshot = await local();
    const [hunk] = await identifyHunks(parsePatch(snapshot.patch));
    await caller().review.saveApprovals({
      review: localRef(snapshot),
      head: snapshot.selected.commit_id,
      changes: [{ identity: hunk, reviewed: true }],
    });
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });
    // And its PR has closed
    state = "closed";

    // When the bookmark is opened again
    const next = await local();

    // Then it starts with fresh progress rather than inheriting the completed review
    expect(await caller().review.approvals({ review: localRef(next) })).toEqual([]);
  });

  test("the reader can mark a hunk seen on the first local load after the PR closes", async () => {
    // Given a bookmark linked to a PR that just closed
    const previous = await local();
    const head = previous.selected.commit_id;
    await recordPullRequest(storage, "example/project/12", [head], false, head);
    state = "closed";
    // When the reader opens the bookmark again
    const next = await local();
    const [identity] = await identifyHunks(parsePatch(next.patch));
    // Then the new review already knows the visible hunk
    expect(next.reviewKey).not.toBe(previous.reviewKey);
    const seen = await caller().review.seeHunk({
      review: localRef(next),
      identity,
      head: next.selected.commit_id,
      base: next.base?.commit_id ?? "",
    });
    expect(seen.seenAt).toBeDefined();
  });

  test("the first read after a PR closes gets an open review even if a newer read fails", async () => {
    // Given two reads waiting for GitHub to report the closure
    const reads = await overlappingReads();
    // When the first succeeds and the second fails
    reads.first.resolve();
    const replacement = await reads.older;
    reads.second.reject(new Error("GitHub unavailable"));
    await expect(reads.newer).rejects.toThrow("GitHub unavailable");
    // Then the first read can mark its hunk seen on a new, open review
    expect(replacement.reviewKey).not.toBe(reads.original.reviewKey);
    expect(replacement.identity?.closed).toBe(false);
    const [identity] = await identifyHunks(parsePatch(replacement.patch));
    const seen = await caller().review.seeHunk({
      review: localRef(replacement),
      identity,
      head: replacement.selected.commit_id,
      base: replacement.base?.commit_id ?? "",
    });
    expect(seen.seenAt).toBeDefined();
  });

  test("the newer comparison wins when overlapping reads both see that a PR closed", async () => {
    // Given two reads of different edits waiting for GitHub to report the closure
    const reads = await overlappingReads();
    // When the older read opens the replacement and the newer one finishes next
    reads.first.resolve();
    const older = await reads.older;
    reads.second.resolve();
    const newer = await reads.newer;
    // Then both use the same replacement and it shows the newer edit
    expect(older.reviewKey).not.toBe(reads.original.reviewKey);
    expect(newer.reviewKey).toBe(older.reviewKey);
    expect(localHeads(newer)).toEqual([newer.selected.commit_id]);
  });

  test("an older read cannot overwrite the newer read's replacement", async () => {
    // Given the newer read opened the replacement first
    const reads = await overlappingReads();
    reads.second.resolve();
    const newer = await reads.newer;
    // When the older read also learns that the PR closed
    reads.first.resolve();
    const older = await reads.older;
    // Then it returns the replacement and leaves the newer comparison intact
    expect(older.reviewKey).toBe(newer.reviewKey);
    expect(localHeads(newer)).toEqual([newer.selected.commit_id]);
  });

  test("a direct read of the replacement takes priority over pending PR reads", async () => {
    // Given the first response opened a replacement while the second read still waits for GitHub
    const reads = await overlappingReads();
    reads.first.resolve();
    await reads.older;
    // And the reader has already opened another edit on the replacement
    await writeFile(`${directory}/file.ts`, "latest();\n");
    const latest = await local();
    // When the pending PR read finally completes
    reads.second.resolve();
    await reads.newer;
    // Then the replacement still shows the latest edit
    expect(localHeads(latest)).toEqual([latest.selected.commit_id]);
  });

  /** Return the commit of each hunk still present in the latest local comparison. */
  function localHeads(snapshot: LocalSnapshot) {
    const hunks = queryLogicalHunks(
      storage.db,
      reviewIdFor(storage, `jj/${id}/${snapshot.reviewKey}`),
    );
    return hunks.flatMap((hunk) => hunk.local_head ?? []);
  }

  /** Start two reads of different edits on the same linked review and pause both at GitHub. */
  async function overlappingReads() {
    const original = await local();
    const head = original.selected.commit_id;
    await recordPullRequest(storage, "example/project/12", [head], false, head);
    state = "closed";
    syncGitHub();
    await writeFile(`${directory}/file.ts`, "newer();\n");
    const edited = await workingCopies.bookmarkSnapshot(id, "feature");

    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const pending = [first, second];
    const started = Promise.withResolvers<void>();
    const pullRequest = github.pullRequest.bind(github);
    github.pullRequest = async (repo, number) => {
      const read = pending.shift()!;
      if (read === second) started.resolve();
      await read.promise;
      return pullRequest(repo, number);
    };
    const older = prepareLocalReview(storage, original, github);
    const newer = prepareLocalReview(storage, edited, github);
    await started.promise;
    return { original, first, second, older, newer };
  }

  test("a delayed local read cannot record an older comparison after the PR closes", async () => {
    // Given a local read waiting for GitHub to report the closure
    const previous = await local();
    const head = previous.selected.commit_id;
    await recordPullRequest(storage, "example/project/12", [head], false, head);
    state = "closed";
    syncGitHub();
    const held = github.hold("pullRequest");
    const delayed = prepareLocalReview(storage, previous, services.github);
    await new Promise<void>((resolve) => setImmediate(resolve));
    // And Biff learns of the closure elsewhere before the reader opens a newer edit
    await recordPullRequest(storage, "example/project/12", [head], true, head);
    await writeFile(`${directory}/file.ts`, "newer();\n");
    const next = await local();
    // When GitHub finally answers the first read
    held.release();
    const stale = await delayed;
    // Then the delayed read finds the new review without adding its old comparison
    expect(stale.reviewKey).toBe(next.reviewKey);
    const [identity] = await identifyHunks(parsePatch(previous.patch));
    await expect(
      caller().review.seeHunk({
        review: localRef(next),
        identity,
        head,
        base: previous.base?.commit_id ?? "",
      }),
    ).rejects.toThrow("This hunk is not in the captured comparison");
  });

  test("starting a new review keeps the previous PR's records intact", async () => {
    // Given a linked review with an approved edit
    const snapshot = await local();
    const [hunk] = await identifyHunks(parsePatch(snapshot.patch));
    await caller().review.saveApprovals({
      review: localRef(snapshot),
      head: snapshot.selected.commit_id,
      changes: [{ identity: hunk, reviewed: true }],
    });
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });

    // When the bookmark starts another review and its file is unmarked
    await client().workingCopies.startReview.mutate({ id: id, bookmark: "feature" });
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });
    const next = await local();
    await caller().review.saveApprovals({
      review: localRef(next),
      head: snapshot.selected.commit_id,
      changes: [{ identity: hunk, reviewed: false }],
    });

    // Then the old PR still has its own approval
    expect(
      (await caller().review.approvals({ review: pullRequest })).map((record) => record.hash),
    ).toEqual([hunk.hash]);
  });

  test("reusing a bookmark for unrelated JJ changes starts fresh without a PR", async () => {
    // Given a reviewed bookmark
    const snapshot = await local();
    const [hunk] = await identifyHunks(parsePatch(snapshot.patch));
    await caller().review.saveApprovals({
      review: localRef(snapshot),
      head: snapshot.selected.commit_id,
      changes: [{ identity: hunk, reviewed: true }],
    });

    // When the same bookmark name moves to unrelated work with identical content
    await jj("new", "main");
    await writeFile(`${directory}/file.ts`, "after();\n");
    await jj("bookmark", "set", "feature", "--allow-backwards");
    const next = await local();

    // Then content similarity does not reuse the old review
    expect(await caller().review.approvals({ review: localRef(next) })).toEqual([]);
  });

  test("file review through the PR approves its local hunks in the same transaction", async () => {
    // Given a linked local and PR review
    const snapshot = await local();
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });
    const files = parsePatch(snapshot.patch);
    const hunks = await identifyHunks(files);

    // When marking the entire file reviewed in the PR
    await caller().review.saveApprovals({
      review: pullRequest,
      head: snapshot.selected.commit_id,
      changes: hunks.map((identity) => ({ identity, reviewed: true })),
    });

    // Then the local view sees only the file's hunk approvals
    expect(
      (await caller().review.approvals({ review: localRef(snapshot) })).map(
        (record) => record.hash,
      ),
    ).toEqual(hunks.map((hunk) => hunk.hash));
  });

  test("multiple matching local reviews are left independent", async () => {
    // Given a local approval whose exact commit is already in the PR
    const snapshot = await local();
    const [hunk] = await identifyHunks(parsePatch(snapshot.patch));
    await caller().review.saveApprovals({
      review: localRef(snapshot),
      head: snapshot.selected.commit_id,
      changes: [{ identity: hunk, reviewed: true }],
    });

    // And another bookmark review contains the same exact commit
    await jj("bookmark", "create", "other-feature");
    await client().workingCopies.openDiff.query({ id: id, bookmark: "other-feature" });

    // When opening the PR with ambiguous identity evidence
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });

    // Then it does not guess which review to adopt
    expect(await caller().review.approvals({ review: pullRequest })).toEqual([]);
  });

  test("linking retains approvals already saved in the PR", async () => {
    // Given PR progress saved before its local view is linked
    const snapshot = await local();
    const [hunk] = await identifyHunks(parsePatch(snapshot.patch));
    await caller().review.saveApprovals({
      review: pullRequest,
      head: snapshot.selected.commit_id,
      changes: [{ identity: hunk, reviewed: true }],
    });

    // When opening the PR with an existing local review
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });

    // Then the local view inherits the PR approval
    expect(
      (await caller().review.approvals({ review: localRef(snapshot) })).map(
        (record) => record.hash,
      ),
    ).toEqual([hunk.hash]);
  });

  test("opening the local review after the PR also discovers shared progress", async () => {
    // Given a reviewed PR before Biff has recorded its local snapshot
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });
    const [hunk] = await identifyHunks(parsePatch(remote.patch));
    await caller().review.saveApprovals({
      review: pullRequest,
      head: remote.selected.commit_id,
      changes: [{ identity: hunk, reviewed: true }],
    });

    // When its local bookmark is opened
    const snapshot = await local();

    // Then the existing PR approval is shared automatically
    expect(
      (await caller().review.approvals({ review: localRef(snapshot) })).map(
        (record) => record.hash,
      ),
    ).toEqual([hunk.hash]);
  });

  test("multiple recorded PRs matching one new local review stay independent", async () => {
    // Given two PRs with the same commit before the local review is opened
    await recordPullRequest(
      storage,
      "example/project/12",
      [remote.selected.commit_id],
      false,
      remote.selected.commit_id,
    );
    await recordPullRequest(
      storage,
      "example/project/13",
      [remote.selected.commit_id],
      false,
      remote.selected.commit_id,
    );

    // When their matching local bookmark is opened
    const snapshot = await local();

    // Then neither PR is chosen arbitrarily
    expect(snapshot.identity?.pr).toBeUndefined();
  });

  test("opening a closed PR cannot attach it to a fresh local review", async () => {
    // Given a reviewed local snapshot and a closed PR with the same commit
    const snapshot = await local();
    const [hunk] = await identifyHunks(parsePatch(snapshot.patch));
    await caller().review.saveApprovals({
      review: localRef(snapshot),
      head: snapshot.selected.commit_id,
      changes: [{ identity: hunk, reviewed: true }],
    });
    state = "closed";

    // When the closed PR is opened
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });

    // Then the local review is not adopted by that ended review
    expect(await caller().review.approvals({ review: pullRequest })).toEqual([]);
  });

  test("comment reads survive a daemon restart", async () => {
    // Given a local review with an opened comment
    const snapshot = await local();
    await caller().review.saveCommentReads({
      review: localRef(snapshot),
      keys: ["local:message-one"],
    });

    // When the durable store is reopened
    await stopServices(services);
    storage = new Storage(`${directory}/.jj/biff.sqlite`);
    services = testServices(storage, github);

    // Then the message retains its read receipt
    expect(commentReadsByAlias(storage, `jj/${id}/${snapshot.reviewKey}`)).toEqual([
      "local:message-one",
    ]);
  });

  test("linking reviews merges comment read receipts from both views", async () => {
    // Given separately recorded local and PR receipts before association
    const snapshot = await local();
    await caller().review.saveCommentReads({
      review: localRef(snapshot),
      keys: ["local:message-one"],
    });
    // And a comment read through the PR URL
    await caller().review.saveCommentReads({ review: pullRequest, keys: ["github:42"] });

    // When the shared commit links the reviews
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });

    // Then both receipts are available through the local review
    expect((await caller().review.discussion({ review: localRef(snapshot) })).commentReads).toEqual(
      ["local:message-one", "github:42"],
    );
  });

  test("concurrent read acknowledgements retain every message", async () => {
    // Given a local review open in two tabs
    const snapshot = await local();
    const ref = localRef(snapshot);

    // When both tabs acknowledge different messages
    await Promise.all([
      caller().review.saveCommentReads({ review: ref, keys: ["local:first"] }),
      caller().review.saveCommentReads({ review: ref, keys: ["local:second"] }),
    ]);

    // Then neither acknowledgement replaces the other
    expect((await caller().review.discussion({ review: ref })).commentReads?.sort()).toEqual([
      "local:first",
      "local:second",
    ]);
  });

  test("a recorded child range does not adopt its parent's PR", async () => {
    // Given only the child's local review is recorded, including its parent's commits
    await jj("new");
    await writeFile(`${directory}/child.ts`, "child();\n");
    await jj("bookmark", "create", "child");
    const child = await workingCopies.bookmarkSnapshot(id, "child", "all", "main");
    const identity = await findOrCreateLocalReview(storage, child);

    // When the parent PR is opened
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });

    // Then ancestor overlap does not associate the child with the parent PR
    expect((await findOrCreateReview(storage, identity.id)).pr).toBeUndefined();
  });

  test("a parent PR recorded first does not adopt a later child range", async () => {
    // Given the parent PR was opened before any local review
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });
    // And the child range includes the parent's commits
    await jj("new");
    await writeFile(`${directory}/child.ts`, "child();\n");
    await jj("bookmark", "create", "child");

    // When the child is recorded against main
    const child = await findOrCreateLocalReview(
      storage,
      await workingCopies.bookmarkSnapshot(id, "child", "all", "main"),
    );

    // Then it remains independent of the parent PR
    expect(child.pr).toBeUndefined();
  });

  test("inferred working-copy extensions retain bookmark-tip linking evidence", async () => {
    // Given unbookmarked agent edits above the pushed feature tip
    await jj("new");
    await writeFile(`${directory}/agent.ts`, "agent();\n");
    const snapshot = await workingCopies.bookmarkSnapshot(id);
    const identity = await findOrCreateLocalReview(storage, snapshot);

    // When the PR for the bookmark is opened
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });

    // Then the bookmark tip, not the unpushed working tip, links the review
    expect(queryReviewMetadata(storage.db, identity.id).pr).toBe("example/project/12");
  });

  test("linked local reviews derive the PR base without a URL override", async () => {
    // Given a feature whose local parent bookmark is above its PR's main base
    await jj("bookmark", "create", "parent");
    await jj("new");
    await writeFile(`${directory}/child.ts`, "child();\n");
    await jj("bookmark", "set", "feature");
    remote = await workingCopies.bookmarkSnapshot(id, "feature", "all", "main");
    await local();
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });

    // When the linked bookmark is loaded with no base parameter
    const snapshot = await local();

    // Then its range comes from the PR relationship, including the parent work
    expect(snapshot.base?.commit_id).toBe(remote.base?.commit_id);
  });

  test("individual commits below the local parent remain selectable in a linked PR range", async () => {
    // Given a linked child PR targeting main rather than its local parent bookmark
    const parent = remote.selected.commit_id;
    await jj("bookmark", "create", "parent");
    await jj("new");
    await writeFile(`${directory}/child.ts`, "child();\n");
    await jj("bookmark", "set", "feature");
    remote = await workingCopies.bookmarkSnapshot(id, "feature", "all", "main");
    await local();
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });

    // When the parent commit is selected from the PR-derived range
    const selected = await client().workingCopies.openDiff.query({
      id: id,
      bookmark: "feature",
      changes: parent,
    });

    // Then local base inference does not exclude that commit
    expect(selected.selected.commit_id).toBe(parent);
  });

  test("a linked target tip need not have been fetched locally", async () => {
    // Given a linked review whose GitHub target advanced beyond the local repository
    await local();
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });
    targetTip = "b".repeat(40);

    // When the local review is reloaded
    const snapshot = await local();

    // Then the known GitHub merge base is used instead of resolving the missing target tip
    expect(snapshot.base?.commit_id).toBe(remote.base?.commit_id);
  });

  test("retargeting the PR changes the automatic base without changing the local review", async () => {
    // Given a linked child PR originally targeting main
    await jj("bookmark", "create", "parent");
    await jj("new");
    await writeFile(`${directory}/child.ts`, "child();\n");
    await jj("bookmark", "set", "feature");
    remote = await workingCopies.bookmarkSnapshot(id, "feature", "all", "main");
    await local();
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });
    const before = await local();
    // And the PR now targets its parent feature
    remote = await workingCopies.bookmarkSnapshot(id, "feature", "all", "parent");

    // When reloading without any base parameter
    const after = await local();

    // Then the same review follows the new target's fork
    expect(after).toMatchObject({
      identity: before.identity,
      base: { commit_id: remote.base!.commit_id },
    });
  });

  test("a child PR cannot link through a parent bookmark tip in its commit list", async () => {
    // Given only the parent local review is recorded
    const parent = await local();
    // And a child PR includes that tip as an ancestor
    await jj("new");
    await writeFile(`${directory}/child.ts`, "child();\n");
    await jj("bookmark", "create", "child");
    remote = await workingCopies.bookmarkSnapshot(id, "child", "all", "main");

    // When the child PR is opened
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });

    // Then only a PR head, not an arbitrary PR commit, can establish the association
    expect((await findOrCreateReview(storage, parent.identity!.id)).pr).toBeUndefined();
  });

  test("local JJ history survives working-commit rewrites without a GitHub review", async () => {
    // Given a locally encountered hunk in the current working commit
    const first = await local();
    const [identity] = await identifyHunks(parsePatch(first.patch));
    await caller().review.seeHunk({
      review: localRef(first),
      identity,
      head: first.selected.commit_id,
      base: first.base?.commit_id ?? "",
    });
    // And another local iteration rewrites that working commit
    await writeFile(`${directory}/file.ts`, "newer();\n");
    // When the combined local review is refreshed
    const second = await local();
    const history = await caller().review.historicalHunks({
      review: localRef(second),
      path: "file.ts",
      comparison: { head: second.selected.commit_id, base: second.base?.commit_id ?? "" },
    });
    // Then its previous encountered text is retained without submission or pushing
    expect(history).toMatchObject({
      observations: [{ diffText: "-before();\n+after();\n" }],
      missing: 0,
    });
  });

  test("linking reviews merges active time from both views", async () => {
    // Given a minute of active time on the local review
    const snapshot = await local();
    const now = Date.now();
    await caller().review.recordActiveTime({
      review: localRef(snapshot),
      segments: [{ id: "local", head: null, startedAt: now - 180_000, endedAt: now - 120_000 }],
    });
    // And a minute of active time through the PR URL
    await caller().review.recordActiveTime({
      review: pullRequest,
      segments: [{ id: "remote", head: null, startedAt: now - 60_000, endedAt: now }],
    });

    // When the shared commit links the reviews
    await client().pr.openDiff.query({ pr: { repo: "example/project", number: 12 } });

    // Then the local review reports both minutes
    expect((await caller().review.activeTime({ review: localRef(snapshot) })).totalMs).toBe(
      120_000,
    );
  });

  test("a linked PR stays with its local review after the bookmark moves on", async () => {
    // Given a local review linked to its PR by the pushed commit
    const snapshot = await local();
    await client().pr.openDiff.query({ pr: pullRequest });
    // And a local amendment that hasn't been pushed
    await writeFile(`${directory}/file.ts`, "newer();\n");
    await local();

    // When the PR is opened again at its old head
    await client().pr.openDiff.query({ pr: pullRequest });

    // Then the PR still resolves to the local review
    expect((await caller().review.findOrCreate({ review: pullRequest })).id).toBe(
      snapshot.identity!.id,
    );
  });

  test("opening a local review starts no background reconciliation", async () => {
    // Given a bookmark with a local review
    // When the reader opens it
    const snapshot = await local();
    // Then the server has no job for the viewer to poll
    expect(reviewReconciliation(storage, `jj/${id}/${snapshot.reviewKey}`)).toBeUndefined();
  });

  test("a PR inherits approvals from an empty unbookmarked @ above its head", async () => {
    // Given an empty @ above a feature that has no bookmark yet
    await jj("bookmark", "delete", "feature");
    await jj("new");
    // And the reader approved the feature in the working-copy diff
    const snapshot = await caller().workingCopies.openDiff({ id, bookmark: "" });
    const [hunk] = await identifyHunks(parsePatch(snapshot.patch));
    await caller().review.saveApprovals({
      review: localRef(snapshot),
      head: snapshot.selected.commit_id,
      changes: [{ identity: hunk, reviewed: true }],
    });
    // When the author bookmarks @- and the reader opens its PR
    await jj("bookmark", "create", "feature", "-r", "@-");
    await caller().pr.openDiff({ pr: pullRequest });
    const records = await caller().review.approvals({ review: pullRequest });
    // Then the PR shows the approval saved against @
    expect(records.map((record) => record.hash)).toEqual([hunk.hash]);
  });

  test("an edited unbookmarked @ stays separate from its parent's PR", async () => {
    // Given an unbookmarked commit on GitHub
    await jj("bookmark", "delete", "feature");
    // And a working copy with another edit above it
    await jj("new");
    await writeFile(`${directory}/child.ts`, "child();\n");
    await caller().workingCopies.openDiff({ id, bookmark: "" });
    // When the reader opens the parent's PR
    await caller().pr.openDiff({ pr: pullRequest });
    // Then Biff keeps the working-copy review independent
    expect((await caller().review.findOrCreate({ review: pullRequest })).local).toBeUndefined();
  });

  test("an empty @ above a bookmarked base stays separate from the base's PR", async () => {
    // Given an explicit WIP review whose diff starts after the feature bookmark
    await jj("new");
    await caller().workingCopies.openDiff({ id, bookmark: "" });
    // When the reader opens the feature PR
    await caller().pr.openDiff({ pr: pullRequest });
    // Then the PR stays separate from the empty WIP review
    expect((await caller().review.findOrCreate({ review: pullRequest })).local).toBeUndefined();
  });

  test("an empty merge does not link the working copy to a parent's PR", async () => {
    // Given two unbookmarked branches with independent edits
    await jj("bookmark", "delete", "feature");
    await jj("new", "main");
    await writeFile(`${directory}/other.ts`, "other();\n");
    // And a working copy that merges them without further edits
    await jj("new", remote.selected.commit_id, "@");
    await caller().workingCopies.openDiff({ id, bookmark: "" });
    // When the reader opens one parent's PR
    await caller().pr.openDiff({ pr: pullRequest });
    // Then the merge stays separate from that PR
    expect((await caller().review.findOrCreate({ review: pullRequest })).local).toBeUndefined();
  });
});
