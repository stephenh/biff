# Cleanup TODO

Open cleanup work, checked against `main` on **2026-12-04**. [ARCHITECTURE.md](ARCHITECTURE.md) describes the current design and refers to these IDs. Finished items are listed at the end so those references still resolve.

Biff has one user. Prefer the simplest design that keeps typed text and review progress safe. Don't add machinery for multiple users, multiple tabs editing the same thing, or offline use.

## Open

### C5 — Retries that can append twice

- `GitHub.submitReview` recovers published comments by their markers, but doesn't say when it can't tell whether GitHub accepted the review.

### B2 — One lock for every review

- **Today:** 26 operations run inside `storage.serialize("review", …)`, so an operation on one review waits for every other review's operations.
- **Goal:** check whether any of them wait on GitHub while holding the lock. If none do, the lock is cheap and this can close. If some do, move the GitHub call outside the lock or lock per review.
- **Known:** editing, deleting, resolving and publishing a local thread call GitHub inside `updateDiscussion`, so they hold the lock for the request.

### B4 — Shared code imports frontend config

- `shared/hunkProgress.ts` and `shared/commentActivity.ts` import `autoReviewedFiles` and `autoReadCommentAuthors` from `src/config`. Move those settings into `shared/`.

### B5 — Shutdown doesn't drain live streams

- `stopServices` stops polling, waits up to ten seconds for work already started, and closes SQLite. Open live streams are cut rather than closed.

### F4 — Resource loading

- **Today:** `useResource` keeps each component's data, applies `mutate` updates at once, and ignores reads that overlap its own writes. Two components that show the same data load it separately. Comment-read receipts come only from the PR conversation or local discussion that carries them; `useCommentReads` adds the keys it is saving, so two components showing one PR agree only after the conversation's next poll.
- **Goal:** only fix what causes visible problems. Don't build a general client cache.

### F5 — The rest of `Viewer.tsx`

- `src/Viewer.tsx` is about 2,100 lines. Its URL/jump history and its scroll/cursor code share many refs with the rest of the viewer. Splitting either out as a hook only moved the coupling, so both were left in place. `src/PullRequestReview.tsx` is about 550 lines.

### Q3 — Background work visibility

- Logs lack the review or PR that a background job was working on. A failed write in Activity keeps its Retry closure until a retry succeeds.

## Possible bugs

Found while documenting dense code. Each one needs a failing test before a fix.

- **Zero-context @@ sections split import groups:** in `findImportGroups` (`shared/importGroups.ts:73` and `:118`), an @@ section with no lines on one side, such as `@@ -5,0 +6,2 @@` from `-U0`, names the line before. That leaves `previousOldEnd` one line short, so the old and new gaps differ and the unchanged gap rows are never added. Full source could have joined the import group across the gap.
- **Flagging from a stale view:** `followUpHunk` (`server/followUps.ts:86`) sets the hunk's `pr_head` to the head the reader saw. If the PR has moved on since then, that head is older than `pr_reconciled_head`. A flagged hunk missing from the latest diff then stays listed until the next push's comparison clears it. A flagged hunk still present drops out of the next comparison's previous units, so that push can count it as new.
- **Merging reviews replaces the local draft:** `mergeReviews` (`server/reviewStore.ts:459`) copies the PR review's draft over the local review's draft when both have one. Decide which draft should win, or keep both.

## Done

- **B1:** procedures call shared domain functions (`discussionActions.ts`, `discussionThreads.ts`); the old HTTP handlers are gone.
- **C1/B3:** agent sessions read their review's discussion and change it through `discussionActions.ts`, like the browser. A session stores only its snapshot, review and acknowledgement; human changes stamp `reviews.human_sequence` in the same transaction as the change.
- **B5 (most):** `createServices` builds every service once for the daemon and for tests; `Services` and `InboxSource` have no optional members; SIGTERM/SIGINT drain work and close SQLite.
- **B6:** API calls are tRPC procedures with ArkType input validation and typed results. The only other routes are `/api/health`, which the CLI checks, and GitHub attachment images.
- **B7:** schema changes are ordered migrations in `server/migrations.ts`.
- **C2:** every human read, resolve and complete request names the messages the reader saw (`keys` is required), so a reply that arrives after loading stays unread. The fallback that read every message is gone.
- **C3:** hunk approvals live in `hunk_approvals`, and file completion is derived from them.
- **C4:** GitHub Viewed is push-only. Saving PR progress sets the file's Viewed checkbox; nothing imports GitHub's marks or syncs them in the background.
- **C5 (most):** local comments, local replies and agent replies require a `submissionId`, and the server dedupes by it. `biff review reply` derives its ID from the session, thread and text, so rerunning the same reply adds it once.
- **F1–F3:** writes are plain optimistic mutations (`useResource().mutate`, `backgroundWrite`); the save queues, `useSaveFeedback`, `useThreadResolutions` and `commentPublications` are gone. The review draft uses "last save wins, and publishing locks the draft".
- **Q1:** CI runs the unit, e2e and full Playwright suites on every PR.
- **Q2:** terminology follows the ARCHITECTURE.md domain table; an audit of remaining names is in progress.
- **PR cache:** each GitHub response (discovery, status, conversation) writes only its own rows. Biff's own writes stamp `biff_changed_at_ms`, and an import that started earlier skips them, so no PR-wide version, `activityVersions` or `archiving` guard is left. Review requests and archives are compared by GitHub's timestamps, and approvers come from saved reviews.

## Not planned

- Joist, GraphQL, or a client cache such as Apollo.
- Remote working-copy providers; see [CLIENT_WORKSPACES.md](CLIENT_WORKSPACES.md).
- Multiple users, multiple processes, or offline browser writes.
