import { describe, expect, test } from "bun:test";
import { Storage } from "../../../src/server/database/storage";
import { createCaller } from "../../../src/server/trpc/router";
import { stopServices } from "../../../src/server/daemon/services";
import { testServices } from "../../support/testServices";
import { FakeGitHub } from "../../fakes/FakeGitHub";

describe("failedChecks", () => {
  test("the API exposes failure links without reading the diff", async () => {
    // Given a PR whose CI reports one failed check
    const github = new FakeGitHub();
    github.open("example/repo/12", {
      failedChecks: [{ name: "ci/tests", url: "https://ci.example/tests" }],
    });
    // And GitHub fails any diff read
    github.pullRequestDiff = async () => {
      throw new Error("The CI popover must not read the diff");
    };
    const services = testServices(new Storage(":memory:"), github);

    // When the failure chooser opens
    const checks = await createCaller(services).pr.failedChecks({
      pr: { repo: "example/repo", number: 12 },
    });
    await stopServices(services);

    // Then it receives actionable check details
    expect(checks).toEqual([{ name: "ci/tests", url: "https://ci.example/tests" }]);
  });
});
