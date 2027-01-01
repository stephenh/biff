import type { ThreadSync } from "../../src/server/reviews/threadAttachments";
import type { Storage } from "../../src/server/database/storage";
import type { GitHubClient } from "../../src/server/github/githubClient";
import { Inbox } from "../../src/server/inbox/inbox";
import { PullRequestSync } from "../../src/server/pullRequests/pullRequestSync";
import { idleThreadSync } from "../fakes/FakeGitHub";

/** The viewer's inbox over `storage` and `github`. It doesn't poll, and by default it moves no threads. */
export function openInbox(
  storage: Storage,
  viewer: string,
  github: GitHubClient,
  now: () => number = Date.now,
  threadSync: Pick<ThreadSync, "refresh"> = idleThreadSync,
): Inbox {
  const sync = new PullRequestSync(storage, viewer, github, threadSync, now);
  return new Inbox(storage, viewer, github, sync, now);
}
