import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { stopServices, type Services } from "../../../src/server/daemon/services";
import { Storage } from "../../../src/server/database/storage";
import { createThread } from "../../../src/server/discussions/discussionActions";
import { readDiscussion } from "../../../src/server/discussions/discussionThreads";
import { recordPullRequest } from "../../../src/server/reviews/reviews";
import { commitAt, FakeGitHub } from "../../fakes/FakeGitHub";
import { gitPatch } from "../../fakes/FakeWorkingCopyProvider";
import { testServices } from "../../support/testServices";

const alias = "example/project/12";
const pr = { repo: "example/project", number: 12 };
const base = "b".repeat(40);
const oldHead = "a".repeat(40);
const newHead = "c".repeat(40);

describe("discussionActions", () => {
  let services: Services;
  let github: FakeGitHub;

  beforeEach(async () => {
    github = new FakeGitHub();
    services = testServices(new Storage(":memory:"), github);
    await openThenPush();
  });
  afterEach(async () => {
    await stopServices(services);
  });

  test("a private comment on an older diff follows its code to the newest diff", async () => {
    // Given a PR whose newest push moved `const size = 1;` from line 1 to line 2
    // When the reader comments on line 1 of the older diff, and `ThreadSync` refreshes the PR
    await comment(oldHead);
    await services.threadSync.refresh(pr.repo, pr.number);
    // Then the thread is on line 2 of the newest diff
    const { threads } = await readDiscussion(services.storage, alias);
    expect(threads).toMatchObject([
      {
        anchor: { line: 1, commitId: oldHead, excerpt: "const size = 1;" },
        attachment: { line: 2, commitId: newHead, matched: true },
      },
    ]);
  });

  test("Biff rejects a private comment on a commit from outside the PR", async () => {
    // Given a commit from outside the PR
    // When the reader comments on that commit
    const saved = comment("d".repeat(40));
    // Then Biff rejects the comment
    await expect(saved).rejects.toThrow("This snapshot does not belong to the review.");
  });

  /**
   * Set up PR 12 just after a push: GitHub is at `newHead`, but Biff has recorded only `oldHead`.
   *
   * The push adds a line above `const size = 1;`.
   */
  async function openThenPush(): Promise<void> {
    const before = { "a.ts": { before: "const old = 1;\n", after: "const size = 1;\n" } };
    const after = { "a.ts": { before: "const old = 1;\n", after: "// Sizes\nconst size = 1;\n" } };
    github.open(alias, {
      head: newHead,
      base,
      commits: [commitAt(oldHead), commitAt(newHead)],
      patch: gitPatch(after),
      comparisons: { [`${base}...${oldHead}`]: gitPatch(before) },
      files: {
        [base]: { "a.ts": "const old = 1;\n" },
        [oldHead]: { "a.ts": "const size = 1;\n" },
        [newHead]: { "a.ts": "// Sizes\nconst size = 1;\n" },
      },
    });
    // Record `oldHead`, as Biff does when a reader opens the PR, so that comments on it pass
    // `requireReviewSnapshot`.
    await recordPullRequest(services.storage, alias, [oldHead], false, oldHead);
  }

  /** Save a private comment on line 1 of the PR's diff at `commitId`. */
  function comment(commitId: string) {
    return createThread(
      services,
      { alias, ...pr },
      { path: "a.ts", side: "RIGHT", line: 1, commitId, baseCommitId: base, body: "Rename this" },
    );
  }
});
