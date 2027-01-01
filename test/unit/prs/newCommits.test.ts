import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { stopServices, type Services } from "../../../src/server/daemon/services";
import { Storage } from "../../../src/server/database/storage";
import { createCaller } from "../../../src/server/trpc/router";
import { commitAt, FakeGitHub } from "../../fakes/FakeGitHub";
import { testServices } from "../../support/testServices";

describe("newCommits", () => {
  let services: Services;
  let github: FakeGitHub;

  beforeEach(() => {
    github = new FakeGitHub();
    services = testServices(new Storage(":memory:"), github);
  });
  afterEach(async () => {
    await stopServices(services);
  });

  test("counts the commits after the head on screen", async () => {
    // Given a PR that gained two commits after the reader opened it at `a…`
    github.open(alias, {
      head: third,
      commits: [commitAt(first), commitAt(second), commitAt(third)],
    });
    // When Biff counts the new commits
    const count = await createCaller(services).pr.newCommits({ pr, head: first });
    // Then it counts only the second and third commits
    expect(count).toBe(2);
  });

  test("gives no count when a rebase replaced the head on screen", async () => {
    // Given a rebase that replaced the reader's commit `a…` with `b…` and `c…`
    github.open(alias, { head: third, commits: [commitAt(second), commitAt(third)] });
    // When Biff counts the new commits
    const count = await createCaller(services).pr.newCommits({ pr, head: first });
    // Then it returns null, because it can't tell which commits are new
    expect(count).toBeNull();
  });
});

const alias = "example/project/12";
const pr = { repo: "example/project", number: 12 };
const [first, second, third] = ["a", "b", "c"].map((digit) => digit.repeat(40)) as [
  string,
  string,
  string,
];
