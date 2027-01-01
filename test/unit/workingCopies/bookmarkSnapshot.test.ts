import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { WorkingCopies } from "../../../src/server/workingCopies/workingCopies";
import { runCommand } from "../../../src/server/daemon/commands";
import { createCaller } from "../../../src/server/trpc/router";
import { acceptSnapshot } from "../../../src/server/agentSessions/reviewSnapshots";
import { Storage } from "../../../src/server/database/storage";
import { stopServices, type Services } from "../../../src/server/daemon/services";
import { testServices } from "../../support/testServices";
import { prepareLocalReview } from "../../../src/server/reviews/prepareLocalReview";

describe("bookmarkSnapshot", () => {
  let directory: string;
  let workingCopies: WorkingCopies;
  let storage: Storage;
  let services: Services;
  let id: string;

  beforeEach(async () => {
    directory = await mkdtemp("/tmp/opencode/biff-bookmark-");
    await jj("git", "init");
    await writeFile(`${directory}/file.ts`, "const first = 0;\nconst second = 0;\n");
    await jj("bookmark", "create", "main");
    await jj("config", "set", "--repo", 'revset-aliases."trunk()"', "main");
    await jj("new");
    await writeFile(`${directory}/file.ts`, "const first = 1;\nconst second = 0;\n");
    await jj("new");
    await writeFile(`${directory}/file.ts`, "const first = 1;\nconst second = 2;\n");
    await jj("bookmark", "create", "feature/test");
    storage = new Storage(`${directory}/.jj/biff.sqlite`);
    services = testServices(storage);
    workingCopies = services.workingCopies;
    id = (await workingCopies.add(directory)).id;
  });
  afterEach(async () => {
    await stopServices(services);
    await rm(directory, { recursive: true, force: true });
  });

  /** Run JJ against the isolated working copy. */
  function jj(...args: string[]) {
    return runCommand(["jj", ...args], { cwd: directory });
  }

  test("all changes loads full source from the trunk base across multiple commits", async () => {
    // Given a bookmark containing two commits
    const review = await workingCopies.bookmarkSnapshot(id);
    // When full source is loaded for its aggregate diff
    const contents = await workingCopies.contents(
      id,
      review.selected.commit_id,
      "file.ts",
      review.base!.commit_id,
    );
    // Then the old source precedes both edits
    expect(contents.oldFile.contents).toBe("const first = 0;\nconst second = 0;\n");
  });

  test("individual commits use their own parent rather than the bookmark base", async () => {
    // Given the two-commit bookmark
    const all = await workingCopies.bookmarkSnapshot(id, "feature/test");
    // When only the tip commit is selected
    const review = await workingCopies.bookmarkSnapshot(id, "feature/test", all.tip!.change_id);
    const contents = await workingCopies.contents(id, review.selected.commit_id, "file.ts");
    // Then its parent already contains the first edit
    expect(contents.oldFile.contents).toBe("const first = 1;\nconst second = 0;\n");
  });

  test("moving a bookmark retains its progress scope", async () => {
    // Given a bookmark review
    const before = await workingCopies.bookmarkSnapshot(id, "feature/test");
    // When another commit is added to the bookmark
    await jj("new");
    await writeFile(`${directory}/file.ts`, "const first = 1;\nconst second = 3;\n");
    await jj("bookmark", "set", "feature/test");
    const after = await workingCopies.bookmarkSnapshot(id, "feature/test");
    // Then progress remains scoped to the bookmark
    expect(after.reviewKey).toBe(before.reviewKey);
  });

  test("an explicit base limits a stacked review to commits above its parent", async () => {
    // Given a stacked bookmark with its first commit as the parent base
    const all = await workingCopies.bookmarkSnapshot(id, "feature/test");
    // When the parent commit is chosen as the base
    const review = await workingCopies.bookmarkSnapshot(
      id,
      "feature/test",
      "all",
      all.revisions[1].commit_id,
    );
    // Then only the tip commit belongs to the review
    expect(review.revisions.map((entry) => entry.commit_id)).toEqual([all.tip!.commit_id]);
  });

  test("the parent bookmark is inferred when only the working commit is unbookmarked", async () => {
    // Given work above a named bookmark
    await jj("new");
    await writeFile(`${directory}/file.ts`, "const first = 1;\nconst second = 3;\n");
    // When the default working-copy view is opened
    const review = await workingCopies.bookmarkSnapshot(id);
    // Then the default review selects the bookmark being edited
    expect(review.bookmark).toBe("feature/test");
  });

  test("a named bookmark excludes later working-copy changes", async () => {
    // Given additional work above the bookmark
    const before = await workingCopies.bookmarkSnapshot(id, "feature/test");
    await jj("new");
    await writeFile(`${directory}/file.ts`, "const first = 1;\nconst second = 3;\n");
    // When the named bookmark is reviewed
    const after = await workingCopies.bookmarkSnapshot(id, "feature/test");
    // Then the diff still ends at the bookmark
    expect(after.patch).toBe(before.patch);
  });

  test("a stacked bookmark automatically uses its nearest bookmarked ancestor", async () => {
    // Given a parent bookmark on the first of two feature commits
    const all = await workingCopies.bookmarkSnapshot(id, "feature/test");
    await jj("bookmark", "create", "parent-feature", "-r", all.revisions[1].commit_id);

    // When reviewing the child without a base override
    const review = await workingCopies.bookmarkSnapshot(id, "feature/test");

    // Then the parent bookmark is the inferred base
    expect(review.base?.commit_id).toBe(all.revisions[1].commit_id);
  });

  test("an explicit base can include changes below the inferred parent bookmark", async () => {
    // Given a parent bookmark in the stack
    const all = await workingCopies.bookmarkSnapshot(id, "feature/test");
    await jj("bookmark", "create", "parent-feature", "-r", all.revisions[1].commit_id);

    // When explicitly choosing main instead
    const review = await workingCopies.bookmarkSnapshot(id, "feature/test", "all", "main");

    // Then both feature commits remain in the review
    expect(review.revisions.map((entry) => entry.commit_id)).toEqual(
      all.revisions.map((entry) => entry.commit_id),
    );
  });

  test("an empty working commit above a bookmark opens its full range against main", async () => {
    // Given two feature commits followed by an empty unbookmarked working commit
    await jj("new");

    // When opening the default review
    const review = await workingCopies.bookmarkSnapshot(id);

    // Then its inferred bookmark and base describe the full feature range
    expect(review).toMatchObject({
      bookmark: "feature/test",
      baseLabel: "main",
      revisions: [{}, {}],
    });
  });

  test("explicit WIP still compares working changes against the parent bookmark", async () => {
    // Given work above a named bookmark
    await jj("new");
    await writeFile(`${directory}/file.ts`, "const first = 1;\nconst second = 3;\n");

    // When the user explicitly selects @
    const review = await workingCopies.bookmarkSnapshot(id, "");

    // Then only WIP above the bookmark is selected
    expect(review).toMatchObject({ bookmark: "", baseLabel: "feature/test", revisions: [{}] });
  });

  test("a bookmark on the working commit takes precedence over the parent's bookmark", async () => {
    // Given a new named review stacked above the feature bookmark
    await jj("new");
    await writeFile(`${directory}/file.ts`, "const first = 1;\nconst second = 3;\n");
    await jj("bookmark", "create", "follow-up");

    // When opening the default review
    const review = await workingCopies.bookmarkSnapshot(id);

    // Then the working bookmark remains the selected review
    expect(review).toMatchObject({ bookmark: "follow-up", baseLabel: "feature/test" });
  });

  test("ambiguous parent bookmark names do not pick a review arbitrarily", async () => {
    // Given two bookmarks on the parent of an unbookmarked working commit
    await jj("bookmark", "create", "other-feature");
    await jj("new");

    // When opening the default review
    const review = await workingCopies.bookmarkSnapshot(id);

    // Then the user can choose the intended bookmark instead of inheriting an arbitrary name
    expect(review.bookmark).toBe("");
  });

  test("new work directly above main remains WIP", async () => {
    // Given new work branching directly from trunk
    await jj("new", "main");
    await writeFile(`${directory}/file.ts`, "const first = 5;\nconst second = 0;\n");

    // When opening the default review
    const review = await workingCopies.bookmarkSnapshot(id);

    // Then main stays the base instead of replacing the working changes
    expect(review).toMatchObject({ bookmark: "", baseLabel: "main", revisions: [{}] });
  });

  test("starting an agent review selects @ instead of the parent bookmark", async () => {
    // Given the /biff startup API and an empty working commit above the feature
    await jj("new");
    const caller = createCaller(services);

    // When /biff starts its review without an explicit revision
    const review = await caller.agentSessions.start({
      path: directory,
      agentSession: "bookmark-inference-test",
    });

    // Then the agent review opens only the working commit above the feature
    expect(review).toMatchObject({
      snapshot: { bookmark: "", baseLabel: "feature/test", revisions: [{}], patch: "" },
    });
  });

  test("an explicit main base uses the fork point when main has advanced", async () => {
    // Given a feature based on the original main
    const original = await workingCopies.bookmarkSnapshot(id, "feature/test", "all", "main");
    // And main now contains unrelated upstream changes
    await jj("new", "main");
    await writeFile(`${directory}/upstream.ts`, "export const upstream = true;\n");
    await jj("bookmark", "set", "main");

    // When resolving a target branch that has advanced independently
    const review = await workingCopies.bookmarkSnapshot(id, "feature/test", "all", "main");

    // Then the diff remains the feature's original changes, without undoing upstream work
    expect(review.patch).toBe(original.patch);
  });

  test("automatic trunk inference retains the old main as its immutable base", async () => {
    // Given a feature based on the original main
    const original = await workingCopies.bookmarkSnapshot(id, "feature/test");
    // And main advances independently
    await jj("new", "main");
    await writeFile(`${directory}/upstream.ts`, "export const upstream = true;\n");
    await jj("bookmark", "set", "main");

    // When opening the feature without a base override
    const review = await workingCopies.bookmarkSnapshot(id, "feature/test");

    // Then full-source loading is anchored to old main, not its moving tip
    expect(review.base?.commit_id).toBe(original.base?.commit_id);
  });

  test("refreshing an inferred bookmark includes agent edits above it against the original base", async () => {
    // Given an agent review inferred from the bookmark below empty @
    await jj("new");
    const caller = collaborationCaller();
    const session = await inferredSession();

    // When the agent edits @ and refreshes its review
    await writeFile(`${directory}/file.ts`, "const first = 1;\nconst second = 3;\n");
    const refreshed = await caller.agentSessions.refresh({ id: session.id });
    const contents = await workingCopies.contents(
      id,
      refreshed.snapshot.selected.commit_id,
      "file.ts",
      refreshed.snapshot.base!.commit_id,
    );

    // Then the reviewed range includes both the original feature and the new agent edit
    expect(contents).toEqual({
      oldFile: { name: "file.ts", contents: "const first = 0;\nconst second = 0;\n" },
      newFile: { name: "file.ts", contents: "const first = 1;\nconst second = 3;\n" },
    });
  });

  test("following working edits preserves the inferred bookmark's durable identity", async () => {
    // Given an inferred bookmark review
    await jj("new");
    const caller = collaborationCaller();
    const session = await inferredSession();

    // When agent edits extend its snapshot
    await writeFile(`${directory}/file.ts`, "const first = 1;\nconst second = 3;\n");
    const refreshed = await caller.agentSessions.refresh({ id: session.id });

    // Then progress and comments still belong to the same review
    expect(refreshed.snapshot.identity).toEqual(session.snapshot.identity);
  });

  test("inferred collaboration follows multiple unbookmarked descendant commits", async () => {
    // Given an inferred bookmark review
    await jj("new");
    const caller = collaborationCaller();
    const session = await inferredSession();

    // When the agent creates another working commit above its first edit
    await writeFile(`${directory}/file.ts`, "const first = 1;\nconst second = 3;\n");
    await jj("new");
    await writeFile(`${directory}/file.ts`, "const first = 4;\nconst second = 3;\n");
    const refreshed = await caller.agentSessions.refresh({ id: session.id });
    const working = await workingCopies.revisionSnapshot(id, "@");

    // Then refresh follows the latest working snapshot
    expect(refreshed.snapshot.selected.commit_id).toBe(working.selected.commit_id);
  });

  test("refresh does not follow an unrelated working-copy branch", async () => {
    // Given an inferred feature review
    await jj("new");
    const caller = collaborationCaller();
    const session = await inferredSession();

    // When the working copy switches to new work off main
    await jj("new", "main");
    await writeFile(`${directory}/file.ts`, "unrelated();\n");
    const refreshed = await caller.agentSessions.refresh({ id: session.id });

    // Then the session remains on its original bookmark
    expect(refreshed.snapshot.selected.commit_id).toBe(session.snapshot.selected.commit_id);
  });

  test("refresh stops at a separately bookmarked descendant review", async () => {
    // Given an inferred feature review
    await jj("new");
    const caller = collaborationCaller();
    const session = await inferredSession();

    // When the descendant work is given its own bookmark
    await writeFile(`${directory}/file.ts`, "anotherReview();\n");
    await jj("bookmark", "create", "follow-up");
    await jj("new");
    const refreshed = await caller.agentSessions.refresh({ id: session.id });

    // Then the original review does not absorb the new named review
    expect(refreshed.snapshot.selected.commit_id).toBe(session.snapshot.selected.commit_id);
  });

  test("legacy inferred sessions also follow working edits on refresh", async () => {
    // Given a session saved before the inference flag existed
    await jj("new");
    const caller = collaborationCaller();
    const session = await inferredSession();
    const legacy = { ...session.snapshot };
    delete legacy.followWorkingCopy;
    storage.db
      .query("UPDATE agent_sessions SET snapshot_id=? WHERE id=?")
      .run(acceptSnapshot(storage.db, legacy).snapshotId!, session.id);

    // When the agent edits @ and refreshes that existing session
    await writeFile(`${directory}/file.ts`, "updatedLegacyReview();\n");
    const refreshed = await caller.agentSessions.refresh({ id: session.id });
    const working = await workingCopies.revisionSnapshot(id, "@");

    // Then the old session receives the current working snapshot
    expect(refreshed.snapshot.selected.commit_id).toBe(working.selected.commit_id);
  });

  test("a working commit in an inferred range remains individually selectable", async () => {
    // Given an inferred review that includes agent edits above its bookmark
    await jj("new");
    await writeFile(`${directory}/file.ts`, "updatedWorkingCommit();\n");
    const caller = collaborationCaller();
    const session = await caller.agentSessions.start({ path: directory });

    // When the toolbar opens the working commit from that range
    const review = await caller.workingCopies.openDiff({
      id,
      bookmark: "feature/test",
      changes: session.snapshot.selected.change_id,
      follow: true,
    });

    // Then the selected commit is still part of the range
    expect(review).toMatchObject({ selected: { commit_id: session.snapshot.selected.commit_id } });
  });

  test("a stale ancestor bookmark below the trunk fork is not the review base", async () => {
    // Given an old bookmark below the feature's actual fork point
    await jj("new", "main");
    await jj("bookmark", "create", "old", "-r", "main");
    await writeFile(`${directory}/upstream.ts`, "upstream();\n");
    await jj("bookmark", "set", "main");
    const fork = (await jj("log", "--no-graph", "-r", "main", "-T", "commit_id")).trim();
    await jj("new");
    await writeFile(`${directory}/fresh.ts`, "feature();\n");
    await jj("bookmark", "create", "fresh");
    // And main has moved again, leaving old as the sole bookmarked ancestor
    await jj("new", "main");
    await writeFile(`${directory}/later.ts`, "later();\n");
    await jj("bookmark", "set", "main");

    // When the feature's base is inferred
    const snapshot = await workingCopies.bookmarkSnapshot(id, "fresh");

    // Then it starts at the trunk fork, excluding upstream work
    expect(snapshot.base?.commit_id).toBe(fork);
  });

  test("opening a review saves no snapshot", async () => {
    // Given a bookmark with changes

    // When the browser opens its review
    await createCaller(services).workingCopies.openDiff({ id, bookmark: "feature/test" });

    // Then nothing is saved in review_snapshots, because only agent sessions save snapshots
    expect(storage.db.query("SELECT id FROM review_snapshots").all()).toEqual([]);
  });

  /** Preserve coverage for inferred sessions created before startup defaulted to @. */
  async function inferredSession() {
    const snapshot = await workingCopies.bookmarkSnapshot(id);
    return services.agentSessions.start(
      await prepareLocalReview(storage, snapshot, services.github, workingCopies),
      "legacy-inferred-agent",
    );
  }

  /** Exercise startup, durable identity preparation, and refresh through the actual session procedures. */
  function collaborationCaller() {
    return createCaller(services);
  }
});
