# Cleanup TODO

Open cleanup work, checked against `main` on **2026-12-04**. [ARCHITECTURE.md](ARCHITECTURE.md) describes the current design and refers to these IDs. Finished items are listed at the end so those references still resolve.

Biff has one user. Prefer the simplest design that keeps typed text and review progress safe. Don't add machinery for multiple users, multiple tabs editing the same thing, or offline use.

## Open

### C1/B3 — Agent sessions change threads through their own model

- **Today:** a review opened with `/biff` has an agent session. Its browser UI and the `biff review` CLI change threads through `server/trpc/agentReview.ts` and `AgentSessions`, which copy threads out of the review's discussion and merge edits back (`syncDiscussion`, `mergeThreadEdits` in `server/agentSessions.ts`). A review without an agent changes the same threads through `server/trpc/reviewDiscussion.ts` and `discussionActions.ts`. Resolve and edit/delete already share code; replies, and the session's copy of the threads, don't.
- **Goal:** one way to change a thread. The session keeps only what is specific to it, such as which messages the agent has been sent and acknowledged.
- **Done when:** replying, resolving and editing behave the same with or without an agent, and a crash between the discussion save and the session save can't lose or resend feedback.

### C2 — Reading a thread marks only the messages the reader saw

- **Today:** `receiptSnapshot` in `server/discussionActions.ts` treats a request with no message keys as "every message in the thread". If a reply arrives between loading the thread and pressing Space, it is marked read without being seen.
- **Goal:** human resolve/complete/read requests always name the messages they acknowledge. Decide what CLI callers send.

### C4 — GitHub Viewed sync policy

- **Today:** `server/githubViewedSync.ts` (about 300 lines) and `server/reconciliation.ts` push Viewed marks derived from hunk progress and pull marks made on GitHub.
- **Open questions:** what happens to Viewed marks changed on GitHub for the same head, when the head or base moves during a write, and after a quick reversal. Whether this needs to be as general as it is.

### C5 — Retries that can append twice

- `agentReview.reply` still accepts requests without a `submissionId`, because the `biff review reply` CLI sends none. An agent that reruns the command after a lost response posts twice.
- `GitHub.submitReview` recovers published comments by their markers, but doesn't say when it can't tell whether GitHub accepted the review.

### B2 — One lock for every review

- **Today:** 26 operations run inside `storage.serialize("review", …)`, so an operation on one review waits for every other review's operations.
- **Goal:** check whether any of them wait on GitHub while holding the lock. If none do, the lock is cheap and this can close. If some do, move the GitHub call outside the lock or lock per review.

### B4 — Shared code imports frontend config

- `shared/progress.ts` and `shared/commentActivity.ts` import `autoReviewedFiles` and `autoReadCommentAuthors` from `src/config`. Move those settings into `shared/`.

### B5 — Shutdown doesn't drain live streams

- `stopServices` stops polling, waits up to ten seconds for work already started, and closes SQLite. Open live streams are cut rather than closed.

### F4 — Resource loading

- **Today:** `useResource` keeps each component's data, applies `mutate` updates at once, and ignores reads that overlap its own writes. Two components that show the same data load it separately, and comment-read receipts are fetched on their own even when the parent response has them.
- **Goal:** only fix what causes visible problems. Don't build a general client cache.

### F5 — The rest of `Viewer.tsx`

- `src/Viewer.tsx` is about 2,100 lines. Its URL/jump history and its scroll/cursor code share many refs with the rest of the viewer. Splitting either out as a hook only moved the coupling, so both were left in place. `src/PullRequestReview.tsx` is about 550 lines.

### Q3 — Background work visibility

- Logs lack the review or PR that a background job was working on. A failed write in Activity keeps its Retry closure until a retry succeeds.

## Possible bugs

Found while documenting dense code. Each one needs a failing test before a fix.

- **Next from a file with no change blocks:** `nextUnreviewed` in `src/Viewer.tsx:649-655` finds no current block (`current` is -1) on a file without text changes, such as a mode-only file. Next then starts at the first block of the whole review, even in an earlier file, and Previous finds nothing. Decide whether Next should continue after the current file.
- **Zero-context hunks split import groups:** in `findImportGroups` (`shared/importGroups.ts:73` and `:118`), a hunk with no lines on one side, such as `@@ -5,0 +6,2 @@` from `-U0`, names the line before. That leaves `previousOldEnd` one line short, so the old and new gaps differ and the unchanged gap rows are never added. Full source could have joined the import group across the gap.
- **Merging reviews replaces the local draft:** `mergeReviews` (`server/reviewStore.ts:459`) copies the PR review's draft over the local review's draft when both have one. Decide which draft should win, or keep both.
- **Flagging a hunk raises new changes:** `followUpHunk` (`server/followUps.ts:93`) clears `pr_reconciled_head`. The next classified comparison at the same head then finds no previous units (`server/logicalHunks.ts:312`), counts every reviewable hunk as new, and sets `new_changes` on a PR the reader already reviewed. Repro: publish a review, flag a hunk, record the same head again, and `new_changes` becomes 1.

## Done

- **B1:** procedures call shared domain functions (`discussionActions.ts`, `discussionThreads.ts`); the old HTTP handlers are gone. The agent-session part continues in C1/B3.
- **B5 (most):** `createServices` builds every service once for the daemon and for tests; `Services` and `InboxSource` have no optional members; SIGTERM/SIGINT drain work and close SQLite.
- **B6:** API calls are tRPC procedures with ArkType input validation and typed results. The only other routes are `/api/health`, which the CLI checks, and GitHub attachment images.
- **B7:** schema changes are ordered migrations in `server/migrations.ts`.
- **C3:** hunk approvals live in `hunk_approvals`, and file completion is derived from them.
- **C5 (most):** local comments, local replies and agent-session messages carry a `submissionId`, and the server dedupes by it.
- **F1–F3:** writes are plain optimistic mutations (`useResource().mutate`, `backgroundWrite`); the save queues, `useSaveFeedback`, `useThreadResolutions` and `commentPublications` are gone. The review draft uses "last save wins, and publishing locks the draft".
- **Q1:** CI runs the unit, e2e and full Playwright suites on every PR.
- **Q2:** terminology follows the ARCHITECTURE.md domain table; an audit of remaining names is in progress.

## Not planned

- Joist, GraphQL, or a client cache such as Apollo.
- Remote working-copy providers; see [CLIENT_WORKSPACES.md](CLIENT_WORKSPACES.md).
- Multiple users, multiple processes, or offline browser writes.
