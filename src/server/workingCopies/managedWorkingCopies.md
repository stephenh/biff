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

Only an AI turn requests a checkout. These callers also tell `observeHead` which revision GitHub reported:

- **Ask AI, Reply, Retry:** [`insightsRouter`](../insights/insightsRouter.ts) calls [`AgentRuns.start`](../agentSessions/agentRuns.ts). When a worker takes the turn, [`answerQuestion`](../insights/insights.ts) fetches the overview and calls `withWorktree` before refreshing the thread's location. A turn still waiting for a worker has no lease.
- **Inbox discovery and tracking:** [`Inbox.track` and `Inbox.fetch`](../inbox/inbox.ts) use `readHeads` to report each batch of search results or tracked PRs before loading conversations.
- **PR refresh:** [`PullRequestReads.fetch`](../pullRequests/pullRequestReads.ts) reports the overview's head without waiting for the conversation. It falls back to the status head if the overview fails.
- **Opening a diff:** [`pr.openDiff`](../pullRequests/prRouter.ts) reports `diff.pr.head.sha`, even when the reader selects an individual commit.
- **Moving thread attachments:** [`ThreadSync.sync`](../discussions/threadSync.ts) reports the head when it fetches the PR itself. When `openDiff` supplies a diff, sync uses it without reporting its head again.

Callers record `performance.now()` when they request the PR head. If an earlier request finishes late, `observeHead` keeps the head from the later request. The manager keeps one SHA and request start time per PR until the daemon exits, even when the PR has no checkouts.

For example, Biff has an idle checkout for head A. At `10 ms`, a question requests the PR. At `20 ms`, the inbox starts a refresh that reports head B. Biff removes the idle checkout for A. When GitHub finally returns A to the question, Biff recreates A to match the question's diff. When the last reader finishes, Biff still has B on record, so it releases A again.

## Shutdown and restart

- **Shutdown:** [`stopServices`](../daemon/services.ts) stops the agents and the manager. `AgentRuns.stop` clears queued turns and cancels active ones. `ManagedWorkingCopies.stop` aborts Git preparation and releases idle checkouts. Remaining readers release their checkouts as they finish.
- **Startup:** `startServices` runs `cleanOrphans` in the background. It removes `cloning/` and directories named `<PR number>-<head SHA>` unless the new manager already holds a lease for that checkout. Cleanup shares the repository queue with cloning, so it cannot interrupt a live clone. It leaves `repo.git/` and unrelated names alone.

The 24-hour timer lives in memory. A restart discards it. The separate 15-minute timeout applies to each Git command during preparation.

[Lifecycle tests](../../../test/unit/workingCopies/managedWorkingCopies.test.ts) use temporary Git repositories and a fake GitHub client.
