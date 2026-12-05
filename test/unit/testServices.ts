import type { RunCommand } from "../../server/commands";
import { GitHub } from "../../server/github";
import { createServices, type Services } from "../../server/services";
import type { Storage } from "../../server/storage";
import { offlineGitHub } from "./offlineGitHub";

/**
 * Every service the daemon builds, over `storage`, with `gh` answered by `github`.
 *
 * Tests get the same wiring as `server/index.ts`, so none can leave a service out and see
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
