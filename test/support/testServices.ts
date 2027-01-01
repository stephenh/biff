import { onTestFinished } from "bun:test";
import type { GitHubClient } from "../../src/server/github/githubClient";
import { createServices, stopServices, type Services } from "../../src/server/daemon/services";
import { Storage } from "../../src/server/database/storage";
import { createCaller } from "../../src/server/trpc/router";
import { FakeGitHub } from "../fakes/FakeGitHub";

/** Call inside a Bun test for isolated services. Bun calls `stopServices` after the test. */
export function testContext(): {
  storage: Storage;
  github: FakeGitHub;
  services: Services;
  caller: ReturnType<typeof createCaller>;
} {
  const storage = new Storage(":memory:");
  const github = new FakeGitHub();
  const services = testServices(storage, github, github.login);
  onTestFinished(() => stopServices(services));
  return { storage, github, services, caller: createCaller(services) };
}

/**
 * Every service the daemon builds, over `storage`, with GitHub answered by `github`.
 *
 * Tests get the same wiring as `src/server/daemon/index.ts`, so none can leave a service out and see
 * different behavior. Nothing polls: a test drives background work itself. Close with
 * `stopServices` to give background work time to finish before SQLite closes.
 *
 * The default `FakeGitHub` holds no PRs, so any GitHub read fails, which suits a test that never
 * expects to reach GitHub. Tests must not run the real `gh`: it would read or publish to GitHub
 * with the developer's credentials. `viewer` is the inbox reader's GitHub login.
 */
export function testServices(
  storage: Storage,
  github: GitHubClient = new FakeGitHub(),
  viewer = "reviewer",
  managedWorkingCopies?: Services["managedWorkingCopies"],
): Services {
  return createServices(storage, github, viewer, {
    managedWorkingCopies,
    executeTurn: async () => ({ body: "Claude's answer" }),
  });
}
