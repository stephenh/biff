import type { RunCommand } from "../../src/server/daemon/commands";
import { GitHub } from "../../src/server/github/github";
import { createServices, type Services } from "../../src/server/daemon/services";
import type { Storage } from "../../src/server/database/storage";

/**
 * Every service the daemon builds, over `storage`, with `gh` answered by `github`.
 *
 * Tests get the same wiring as `src/server/daemon/index.ts`, so none can leave a service out and see
 * different behavior. Nothing polls: a test drives background work itself. Close with
 * `stopServices` instead of `storage.close()`, so admitted background work finishes first.
 *
 * Pass a `GitHub` instead of a `gh` fake when the test also calls it directly.
 * `viewer` is the inbox reader's GitHub login.
 */
export function testServices(
  storage: Storage,
  github: GitHub | RunCommand = offlineGitHub,
  viewer = "reviewer",
): Services {
  return createServices(
    storage,
    github instanceof GitHub ? github : new GitHub(github, storage),
    viewer,
  );
}

/**
 * A `gh` that answers nothing, for tests that never expect to reach GitHub.
 *
 * Tests must not run the real `gh`: it would read or publish to GitHub with the developer's credentials.
 */
export async function offlineGitHub(args: string[]): Promise<string> {
  throw new Error(`Unexpected GitHub call in a test: ${args.join(" ")}`);
}
