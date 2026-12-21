# Cleanup TODO

Open cleanup work, checked against `main` on **2026-12-04**. [ARCHITECTURE.md](ARCHITECTURE.md) describes the current design and cites a few of these IDs. Finished items are listed at the end so older references still resolve.

Biff has one user. Prefer the simplest design that keeps typed text and review progress safe. Don't add machinery for multiple users, multiple tabs editing the same thing, or offline use.

## Open

### C5 — Retries that can append twice

- A comment or reply whose write fails with a dropped connection, a 5xx or a timeout shows gh's raw error, although GitHub may have accepted it. Retry is safe, because it looks for the comment's marker first, but the message doesn't say the outcome is unknown, as a review's does.

### F4 — Resource loading

- **Today:** `useResource` keeps each component's data, applies `mutate` updates at once, and ignores reads that overlap its own writes. Two components that show the same data load it separately. Comment-read receipts come only from the PR conversation or local discussion that carries them; `useCommentReads` adds the keys it is saving, so two components showing one PR agree only after the conversation's next poll.
- **Goal:** only fix what causes visible problems. Don't build a general client cache.

### F5 — The rest of `Viewer.tsx`

- `src/client/viewer/Viewer.tsx` is about 1,750 lines. Navigation is split out: a pure model (`viewerNavigation.ts`), the cursor's scrolling (`useCursorScroll.ts`), and URL and history (`useReviewNavigation.ts`). About 370 of the remaining lines are JSX. The file bar and the reviewed-hunk styling are the next candidates to move out. `src/client/pullRequests/PullRequestReview.tsx` is about 550 lines.

### Q3 — Background work visibility

- Logs lack the review or PR that a background job was working on. A failed write in Activity keeps its Retry closure until a retry succeeds.

## Done

- [x] **Posting comments:** `usePendingReview` saves the comment, posts it to GitHub and retires Retry when the reader changes or removes it.
- [x] **AI runs:** `AgentRuns` saves each attempt with its question and queues it after the transaction commits.
- [x] **Private drafts:** `localDrafts.ts` keeps each question with its comparison and each reply with its thread. It also preserves submission IDs for retries.
- [x] **Preparing comments:** `ThreadSync` follows unchanged hunks for standalone posts and checks the reviewed comparison for whole reviews.
- [x] **PR heads:** `GitHubClient.overviewAndStatus` starts both reads together. Biff uses the overview's head unless that read fails.
- **B1:** procedures call shared domain functions (`discussionActions.ts`, `discussionThreads.ts`); the old HTTP handlers are gone.
- **B2:** no operation waits on GitHub while it holds the `"review"` queue. Changes to a Biff thread call GitHub first, then save GitHub's answer, and `updateDiscussion` only takes a synchronous change. The single queue stays, because everything else in it is a short SQLite write.
- **C1/B3:** agent sessions read their review's discussion and change it through `discussionActions.ts`, like the browser. A session stores only its snapshot, review and acknowledgement; human changes save their discussion version as `reviews.human_change_version` in the same transaction.
- **B5:** `createServices` builds every service once for the daemon and for tests; `Services` has no optional members. SIGTERM/SIGINT close live streams so browsers reconnect, answer agents' long polls, wait for open responses and admitted work, and close SQLite.
- **B6:** API calls are tRPC procedures with ArkType input validation and typed results. The only other routes are `/api/health`, which the CLI checks, and GitHub attachment images.
- **B7:** schema changes are ordered migrations in `src/server/database/migrations.ts`.
- **C2:** every human read, resolve and complete request names the messages the reader saw (`keys` is required), so a reply that arrives after loading stays unread. The fallback that read every message is gone.
- **C3:** hunk approvals live on `logical_hunks` (`reviewed_head`, `reviewed_at`), and file completion is derived from them.
- **C4:** GitHub Viewed is push-only. Saving PR progress sets the file's Viewed checkbox; nothing imports GitHub's marks or syncs them in the background.
- **C5 (most):** local comments, local replies and agent replies require a `submissionId`, and the server dedupes by it. `biff review reply` derives its ID from the session, thread and text, so rerunning the same reply adds it once. A review write that GitHub may have accepted, after a dropped connection, a 5xx or a timeout, first looks for its receipt, and otherwise reports the review as unconfirmed with a Retry that checks GitHub first.
- **F1–F3:** writes are plain optimistic mutations (`useResource().mutate`, `backgroundWrite`); the save queues, `useSaveFeedback`, `useThreadResolutions` and `commentPublications` are gone. The pending review uses "last save wins, and publishing locks the draft".
- **Q1:** CI runs the unit, e2e and full Playwright suites on every PR.
- **Q2:** terminology follows the ARCHITECTURE.md glossary; an audit of remaining names is in progress.
- **PR cache:** each GitHub response (discovery, status, conversation) writes only its own rows. Biff's own writes stamp `biff_changed_at_ms`, and an import that started earlier skips them, so no PR-wide version, `activityVersions` or `archiving` guard is left. Review requests and archives are compared by GitHub's timestamps, and approvers come from saved reviews.

## Parked

### Inbox archive and snooze names (rename group B)

The inbox's archive and snooze code still uses vague names. This rename is parked. When it resumes, the proposed names are:

| Today               | Proposed                                 |
| ------------------- | ---------------------------------------- |
| `PersonalState`     | `ArchiveState`                           |
| `InboxAction`       | `ArchiveAction`                          |
| `inbox.triage`      | `inbox.updateArchive`                    |
| `saveAction`, `act` | `applyArchiveAction`, `saveArchiveState` |
| `archiveEligible`   | `autoArchiveCompleted`                   |

## Not planned

- **One conversation import for the inbox and the PR page.** `Inbox.importConversation`, `refreshConversation` and `PullRequestReads` all save rows through `importConversation`, but the steps around it differ. The inbox records GitHub's `updatedAt` so it can skip unchanged PRs. It also marks comments read before importing, creates a review only when there's activity, and attaches threads through its own `threadSync.refresh` for the head it saw. `refreshConversation` always creates a review, resets since-review state for the viewer, and attaches threads to its answer. Sending the inbox through it would create a review for every tracked PR and reset since-review state on each refresh, so the paths stay separate.
- Joist, GraphQL, or a client cache such as Apollo.
- Remote working-copy providers; see [CLIENT_WORKSPACES.md](CLIENT_WORKSPACES.md).
- Multiple users, multiple processes, or offline browser writes.
