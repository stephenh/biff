# Managed PR working copies

Ask AI reads a detached Git worktree at a specific PR head. Biff keeps the current checkout for **24 hours after its last reader finishes**. When Biff sees a different head, it queues the old checkout for removal as soon as its readers finish.

[`createServices`](../daemon/services.ts) creates one [`ManagedWorkingCopies`](./managedWorkingCopies.ts) instance for the daemon. The manager tracks one current head per PR and one lease per checkout.

## What Biff keeps on disk

For PR `Example/Project#12`, Biff uses `agents/example%2Fproject/` under the [data directory](../daemon/daemonConfig.ts):

- `cloning/` holds the initial clone until Git finishes. Biff then renames it to `repo.git/`.
- `repo.git/` holds the bare clone. All PRs in the repository share it. Biff keeps it across checkout removal and daemon restarts.
- `12-<head SHA>/` holds a detached worktree for PR 12 at one commit.

The directory name uses the full 40-character SHA. Two PRs at the same commit have separate checkouts. When only the base branch advances, Biff reuses the checkout because the PR head hasn't changed.

`prepare` fetches missing commits by SHA. It pins the head under `refs/biff/heads/` and the base under `refs/biff/bases/`. Those refs keep the commits available after a force push. Removing a worktree leaves the refs intact.

## Checkout lifecycle

A **lease** tracks one checkout path. It counts readers from the moment they request the checkout, including time waiting for Git. The lease can exist before the directory does.

| Event                               | Method         | Effect                                                 |
| ----------------------------------- | -------------- | ------------------------------------------------------ |
| First question                      | `withWorktree` | Counts the reader before queuing Git work.             |
| Git creates the worktree            | `prepare`      | Marks it ready. The agent reads outside the Git queue. |
| Same head, new question             | `withWorktree` | Cancels the timer and adds a reader to the lease.      |
| Last reader leaves the current head | `withWorktree` | Starts a fresh 24-hour idle timer.                     |
| Biff sees a different head          | `observeHead`  | Releases old idle checkouts. Readers keep their files. |
| Last reader leaves an older head    | `withWorktree` | Releases the checkout without starting a timer.        |
| Force push restores a head in use   | `observeHead`  | Makes that checkout current again.                     |
| Idle timer fires                    | `release`      | Deletes the lease and queues removal.                  |

For example, an agent is reading head A when the inbox sees head B. The agent finishes on A. A question about B can start in a separate directory while the first agent reads. The last reader of A queues its removal. Refreshing the inbox alone never creates B or extends its idle timer.

`withWorktree` decrements the reader count in `finally`, even when the agent fails or the reader cancels. For a ready checkout, the table above still applies. If Git never finished preparing the checkout, Biff deletes the lease after the last reader leaves. Git may have left files without registering the worktree. The next `prepare` removes those files and prunes stale Git records.

Biff uses [`Storage.serialize`](../database/storage.ts) to prepare and remove checkouts one at a time per repository. Agents can read checkouts concurrently. `release` deletes the lease and queues `git worktree remove --force` before yielding. A new request for the same path therefore queues behind removal. Biff can save the answer while Git is busy.

## Who reports a PR head

[`createServices`](../daemon/services.ts) connects the GitHub client's [`onHeadObserved`](../github/pullRequestHeads.ts) callback to `ManagedWorkingCopies.observeHead`. All services use the same client. The client reports heads from these reads:

- **Overview:** `pullRequest` returns the head for a question, a [thread refresh](../discussions/threadSync.ts) or any other caller.
- **PR refresh:** [`PullRequestReads.fetch`](../pullRequests/pullRequestReads.ts) calls `overviewAndStatus`. The client reports the overview's head as soon as it arrives. If only the status succeeds, the client reports its head with the time both requests started.
- **Diff:** `pullRequestDiff` reads the overview first, so Biff learns the current head even if a push removed the [selected commit](../pullRequests/prRouter.ts). Thread sync can reuse the diff after Biff has seen a newer head. Reporting the old head as a fresh read could remove the newer checkout.
- **Writes:** The [GitHub client](../github/githubClient.ts) checks the PR before posting inline comments, submitting reviews, removing review requests or marking files viewed. If a push prevents a write, Biff still learns the new head.
- **Inbox:** `searchPullRequests` and `trackedPullRequests` report each PR's head before the [inbox](../inbox/inbox.ts) loads conversations.
- **Stack:** `openPullRequests` reports each PR's head when [`PullRequestReads`](../pullRequests/pullRequestReads.ts) lists the repository's open PRs.

Only an AI turn requests a checkout. For Ask AI, Reply and Retry, [`insightsRouter`](../insights/insightsRouter.ts) asks [`AgentRuns`](../agentSessions/agentRuns.ts) to save and queue the turn. A turn waiting for a worker has no lease. When a worker takes the turn, [`answerQuestion`](../insights/insights.ts) fetches the overview and calls `withWorktree` before refreshing the thread's location.

The client records `performance.now()` when each request starts. If an earlier request finishes late, `observeHead` keeps the head from the later request. The manager keeps one SHA and request start time per PR until the daemon exits, even when the PR has no checkouts.

For example, Biff has an idle checkout for head A. At `10 ms`, a question requests the PR. At `20 ms`, the inbox starts a refresh that reports head B. Biff removes the idle checkout for A. When GitHub finally returns A to the question, Biff recreates A to match the question's diff. When the last reader finishes, Biff still has B on record, so it releases A again.

## Shutdown and restart

- **Shutdown:** [`stopServices`](../daemon/services.ts) stops the agents and the manager. `AgentRuns.stop` clears queued turns and cancels active ones. `ManagedWorkingCopies.stop` aborts Git preparation and releases idle checkouts. Remaining readers release their checkouts as they finish.
- **Startup:** `startServices` runs `cleanOrphans` in the background. It removes `cloning/` and directories named `<PR number>-<head SHA>` unless the new manager already holds a lease for that checkout. Cleanup shares the repository queue with cloning, so it cannot interrupt a live clone. It leaves `repo.git/` and unrelated names alone.

The 24-hour timer lives in memory. A restart discards it. The separate 15-minute timeout applies to each Git command during preparation.

[Lifecycle tests](../../../test/unit/workingCopies/managedWorkingCopies.test.ts) use temporary Git repositories and a fake GitHub client.
