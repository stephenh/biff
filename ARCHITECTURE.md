# Biff architecture

This document describes how Biff works on `main`. [README.md](README.md) covers what Biff does for a reader, [INBOX.md](INBOX.md) covers the inbox rules, [AGENTS.md](AGENTS.md) covers coding conventions and deployment, [test/README.md](test/README.md) covers tests, and [TODO.md](TODO.md) lists open work.

## 1. What Biff is

Biff is a single-user diff reviewer. It shows GitHub PRs and local jj or Git changes in a browser, and it tracks review progress per hunk rather than per file. It keeps a PR inbox with archive, snooze, unread replies and new changes. Coding agents can join a local review and answer the reader's comments.

```text
browser SPA ──┐
biff CLI ─────┼── tRPC over HTTP and SSE ──> Bun daemon (one process) ──> SQLite (inbox.sqlite)
OpenCode ─────┘                                     │
                                                    └──> gh, jj and git subprocesses
```

- **One daemon.** `src/server/daemon/index.ts` builds every service with `createServices` (`daemon/services.ts`). Then it starts inbox polling and serves `/api/*` and the built SPA on `127.0.0.1:4567`. On SIGTERM or SIGINT, the server stops taking requests. `stopServices` closes live streams and answers agents' long polls, stops polling, and waits up to ten seconds for open responses and work already started. Then it closes SQLite. A closed stream ends without tRPC's `return` event, so the browser reconnects to the next daemon.
- **One database.** `Storage` (`database/storage.ts`) holds a single WAL connection to `$BIFF_DATA_DIR/inbox.sqlite`. The schema is the frozen baseline in `schema.ts` plus ordered migrations in `migrations.ts`.
- **Subprocesses.** `runCommand` (`daemon/commands.ts`) runs an argument array without a shell, with a 60-second timeout. `gh` keeps the GitHub credentials, and `jj` and `git` read working copies. The daemon asks `gh` for its token only to fetch image attachments, and never sends it to the browser.
- **Trust boundary.** `createApi` (`daemon/api.ts`) accepts loopback hosts and the one HTTPS origin in `BIFF_PUBLIC_ORIGIN`. It rejects cross-origin and cross-site requests. There are no accounts: whoever reaches the daemon acts as `gh`'s user. The public origin relies on the reverse proxy and Tailscale; see [deploy/README.md](deploy/README.md).
- **Clients.** The browser, the `biff` CLI (`src/cli/`) and the OpenCode plugin (`src/integrations/opencode.ts`) all call the same tRPC router. Only two plain HTTP routes remain: `/api/health`, which the CLI checks for `version: 2`, and `/api/github/attachment/*` for images in rendered Markdown.

## 2. Code layout

Use the same feature path in `src/server/`, `src/shared/`, `src/client/`, `test/unit/` and `test/browser/` wherever the rule applies:

- `reviews/` owns Biff review identity, threads, messages, pending drafts, hunk progress and reconciliation.
- `prs/` owns GitHub PRs, submitted reviews, sync and personal PR state. `prs/inbox/` owns the lists, filters and triage.
- `workingCopies/` registers and reads jj workspaces and Git checkouts.
- `agentSessions/` attaches agents to reviews, saves snapshots and tracks feedback.

Follow the table name through the code. For `review_threads`, `stores/reviewThreadStore.ts` maps `ReviewThreadRow` records. `src/server/reviews/reviewThreads.ts` owns the rules, `src/shared/reviews/reviewThreads.ts` defines shared types, and `test/unit/reviews/reviewThreads.test.ts` tests the behavior. Use `pr` in paths and `Pr` in compound names. Singular `pr_user_state` gives `prUserStateStore.ts` and `prs/prUserState.ts`.

Only create an entity module when it has rules to own. For example, `inbox_queue_prs` has its own store, but `prs/prSync.ts` updates membership when it refreshes a queue. Client hooks use the same nouns, such as `reviews/useLogicalHunks.ts`. Components can keep reader-facing names such as `ReviewProgress`.

The daemon also provides `daemon/`, `database/`, `github/`, `stores/` and `trpc/`. The React app has a shell (`app/`), data access (`resources/`), shared widgets (`ui/`) and UI features such as `viewer/` and `navigation/`.

`test/unit/architecture.test.ts` checks these import rules:

- `src/shared/` imports nothing from the client or the server, not even types.
- The client's only server import is `import type { AppRouter }` from `server/trpc/router`. It gets `ReviewRef` from `src/shared/reviews/reviews.ts`.
- Server `*Router.ts` files call feature modules. Only those modules call stores and open transactions on behalf of a procedure.
- `src/server/github/` imports only its own modules, `src/shared/` and types from `daemon/commands`. Its callers supply the command runner and save the results.
- `src/server/stores/` imports only other stores, `src/server/database/` and `src/shared/`. This keeps SQL independent of features and the client.

AGENTS.md has the rest of the conventions: table ownership, store names, file names and the optimistic-save rules.

## 3. Domain glossary

- **Working copy** (`working_copies`, `git_working_trees`; `workingCopies/`). A registered jj workspace or Git checkout. `WorkingCopies` reads it through `LocalWorkingCopyProvider`, which uses jj when it can and Git otherwise. A live Git working tree's file stamps are saved per `worktree:` version, so file reads can tell when a file changed.
- **Biff review** (`reviews`; `reviews/reviews.ts`). One durable ID spans pushes and can link a local review to its PR.
- **`ReviewId`** (`src/shared/reviews/reviews.ts`). A branded string type for `reviews.id`. Server code uses it so that an alias can't be passed where a review ID belongs.
- **Alias** (`review_aliases`; `reviewAlias` in `src/shared/reviews/reviewAliases.ts`). A request names a PR by `owner/name/12` or a local review by `jj/<workingCopy>/<id>`, even for Git. The browser uses the same key for resources and Activity.
- **Local review** (`local_reviews`, `review_commits`, `review_changes`). A review found by working copy and bookmark. A bookmark is a lookup, not an identity: reusing the name for unrelated changes starts a new review.
- **Review snapshot** (`review_snapshots`; `agentSessions/reviewSnapshots.ts`). Only agent sessions save immutable copies of a local diff (base, head, files). Biff can delete unreferenced snapshots after a day.
- **Agent session** (`agent_sessions`; `agentSessions/agentSessions.ts`). A coding agent attached to one review's discussion. The session records the snapshot, the review and which `humanChangeVersion` the agent has acknowledged. A higher `human_change_version` on the review means the reader has left new feedback.
- **GitHub PR** (`prs`; `prs/prs.ts`). Biff saves the PR's summary, overview and status.
- **GitHub review** (`pr_reviews`; `prs/prReviews.ts`). A reviewer submits a GitHub review on a PR. One PR can have many submitted reviews.
- **Hunk** (`identifyHunks` in `src/shared/diffs/hunkIdentity.ts`; `logical_hunks`). One reviewable part of a diff. Biff splits additions and deletions at paragraph breaks and can split long stretches of JavaScript or TypeScript. In a replacement, Biff keeps all deletions with the first group of additions. A hunk's identity (`HunkIdentity`) includes the path and a hash of the changed text without indentation, plus coordinates for duplicate edits. A non-text change, such as a rename or a binary, is one `metadata` unit.
- **Approval** (`logical_hunks.reviewed_head` and `reviewed_at`; `reviews/logicalHunks.ts`). When the reader approves a hunk, Biff records the head the reader saw. Biff considers a file complete when the reader has approved every reviewable hunk. There is no file-level approval.
- **Thread** (`review_threads`; `stores/reviewThreadStore.ts`). A conversation on lines of a file, or a PR's general conversation. `kind` says where it started: `biff` (written in Biff, unpublished until the reader publishes it), `pendingReview` (a pending comment) or `github` (imported from GitHub).
- **Message** (`review_messages`; `reviews/reviewMessages.ts`). One comment in a thread, by the reader, an agent or a GitHub user. It keeps GitHub's IDs once published.
- **Anchor** (`thread_anchors`; `stores/threadAnchorStore.ts`). Where the thread was written: file, side, lines, commit and selected text, linked to a hunk. Re-anchoring adds an anchor; the thread keeps every anchor, and the latest one counts.
- **Attachment** (`thread_attachments`, `thread_attachment_heads`). Where Biff shows the thread in the latest comparison. `ThreadSync` moves it when the PR changes; it never moves the comment on GitHub.
- **Pending review** (`pending_reviews` and `pendingReview` threads; `reviews/pendingReviews.ts`). Biff's unsent GitHub review: a summary plus pending comments. A pending comment is one line comment in it.
- **Follow-up** (`logical_hunks.follow_up`, `review_threads.follow_up`; `reviews/followUps.ts`). A personal flag on a hunk or thread. Flagging a hunk also approves it.
- **Read receipt** (`review_comment_reads`; `reviews/reviewCommentReads.ts`). One message marked read, keyed like `general:123` or `github:456`. A new reply is unread even when its thread's earlier messages are read.
- **New changes** (`pr_user_state.new_changes` and `changes_version`; `prs/prUserState.ts`). A flag that a push added reviewable hunks after the reader's last submitted review. It clears when the reader submits a review of the new head, or marks the changes reviewed.
- **Inbox tab and filter** (`InboxTab`, `InboxFilter` and `inboxMatches` in `src/shared/prs/inbox/inbox.ts`; `inbox_queues`, `inbox_tracked_prs`). Tabs are `authored` (My PRs) and `requested` (Needs Review). Each tab's list is filtered by Todo, Waiting, Shipped, Snoozed, Archived or All.
- **Archive and snooze** (`pr_user_state`, `inbox_tracked_prs.auto_archived_at_ms`; `prs/inbox/inbox.ts`). Personal inbox state. A manual archive is a time; the inbox also archives completed PRs by itself. A snooze lasts one day.

After opening a PR, an agent runs `biff review start --pr` to attach to it. Its session then shares the PR's review. While an `opencode:` session on that review is open, the discussion's `agentAttached` is true. The PR page then offers **Send to agent** instead of **Ask AI**: the private comment is an ordinary Biff thread, and the OpenCode plugin forwards it to the conversation.

## 4. Server structure

**Layers.** A request goes through three layers:

1. A tRPC procedure in a feature's `*Router.ts` validates input with ArkType and declares its return type. `src/server/trpc/router.ts` preserves the API namespaces `agentSessions`, `inbox`, `insights`, `pr`, `review` and `workingCopies`.
2. A feature module runs the use case. `createServices` builds stateful services such as `Inbox`, `PullRequestSync`, `Publication`, `ThreadSync` and `AgentSessions` once.
3. A store, which runs the SQL.

Name standalone workflows across entities for the operation. `reviews/reviewMerge.ts` links reviews and moves their data. `reviews/reviewProgress.ts` coordinates progress saves and GitHub Viewed updates. `prs/prDiff.ts` opens a diff, `prs/prComments.ts` handles PR comments and `prs/prReviewSubmission.ts` submits a pending review. Keeping these operations together lets the feature control queue entry, GitHub calls, transactions and notifications after commit.

Domain code rejects a request by throwing a plain `Error`. The `domainErrors` middleware in `trpc/init.ts` turns it into a 400 with that message.

**Stores.** Each application table has one store in `src/server/stores/`. `architecture.test.ts` derives the filenames from the migrated schema. For example, only `reviewThreadStore.ts` writes `review_threads` outside migrations. A query that returns threads belongs there even if it joins `review_messages`. Stores run SQL synchronously and map rows. `database/` owns SQLite setup, migrations and `schema_migrations`.

The caller opens the transaction and sequences writes across stores. A `*Store.ts` export starts with the kind of SQL it runs: `query`, `insert`, `update`, `upsert`, `delete`, or `store` for a mix.

**Transactions and the review queue.** `storage.serialize(key, operation)` runs async operations with the same key one at a time, in process. Most review writes use the key `"review"`, so a read that waits on that queue sees every earlier write. A transaction never stays open across an `await`, and nothing waits on GitHub inside the review queue. `updateDiscussion` takes a synchronous change, so the compiler rejects an async one. Publishing, editing, deleting and resolving a Biff thread call GitHub first, then save GitHub's answer in the queue. Those four also share a `thread:<id>` queue, so two tabs publishing one thread post it once, and an edit made during a publish waits, then edits the posted comment. Other queue keys are narrower, such as `github-read:<alias>` for a PR's refresh and `agent_working_copy:<id>` for starting sessions. `perStorage` shares queues and listeners among everything that uses one database. All of this assumes one daemon process.

**From alias to `ReviewId`.** Procedures look the review up once with the helpers in `trpc/refs.ts`. `requestAlias` rejects working copies that aren't registered. `findOrCreateReviewId` serves writes. `findReviewId` serves reads, and it never creates a review, so `readDiscussion` returns an empty discussion with no `identity` for a PR nobody has opened. Some work waits on GitHub and must not create a review until it commits. It stays keyed by alias and looks the ID up inside its transaction: `updateDiscussion`, the reconciliation jobs, and acknowledging new changes.

**Linking a local review to its PR.** `pr.openDiff` records a PR's commits and head with `recordPullRequest`, and a local snapshot goes through `findOrCreateLocalReview`. Both call `linkReviews` in the same transaction. `queryLinkCandidates` pairs an open PR review with an open local review whose recorded bookmark tip is one of the PR's heads. Only one-to-one pairs merge. `mergeReviews` (`reviews/reviewMerge.ts`) moves every table's rows through their owning stores, repoints the PR's alias, and deletes the PR's review, so the link is permanent. If that happens after a procedure looked up the old ID, the `reviewMerges` middleware answers CONFLICT with "Reload to continue". A reload then finds the merged review.

**Saved PR diffs.** `pr.openDiff` shows a PR's whole diff from SQLite. Biff doesn't store the patch itself. `ThreadSync` records each of its hunks in `logical_hunks` and `logical_hunk_observations`, with the unchanged lines around it (`pr_context_before`, `pr_context_after`). `readSavedPatch` puts the patch back together from those rows (`renderPatch`). Before the save, Biff checks that the rebuilt patch parses to the same hunks as GitHub's. If it doesn't, Biff leaves the context `NULL`, and that diff keeps coming from GitHub. The PR's commits are in `prs.overview_json` (`savedCommits`), and stay there until its head or base changes. Saved diffs also say which changed lines only change imports (`importLines`). So the browser downloads a file's source only when the reader asks for more of it, such as by expanding unchanged lines or searching.

**Reconciliation.** When Biff hasn't saved the newest head and base it knows of, `pr.openDiff` reads the diff from GitHub, and starts a background job for that comparison (`reviews/reconciliationJobs.ts`). I.e. the reader opens a PR the inbox has never seen, or a second after Biff learned of a push. Opening the same comparison again reuses the job. The job first moves thread attachments (`ThreadSync`), then classifies hunks and records them (`recordPrHunks`), so the next open comes from SQLite. Reads of approvals, follow-ups, the pending review and a PR's Biff threads wait for the attachments, not for classification.

## 5. GitHub data flow

**The client.** `GitHubClient` (`github/githubClient.ts`) lists everything Biff reads from and writes to GitHub. It returns what GitHub said and saves nothing. `GhClient` implements it with `gh`, and tests use the stateful `FakeGitHub`. `GhCommand` (`github/ghCommand.ts`) runs `gh api` and handles pagination and GraphQL errors. A read gets at most three attempts. After a 5xx it waits about 1s, then 2s, plus jitter. After a dropped connection it retries once, at once, over HTTP/1.1. Rate limits and permission errors don't retry. Writes never retry, because GitHub may have accepted them.

**Each response writes its own rows.** Inbox discovery saves each PR's summary, overview and status. `PullRequestSync` (`prs/prSync.ts`) waits for a page refresh's overview and status, and saves whichever succeeded. It then saves the conversation in its own transaction. So a failed status read can't withhold a good overview. `importConversation` (`prs/conversationImport.ts`) writes comments, reviews and threads. It marks rows GitHub no longer returns as deleted (`remote_deleted_at`) rather than removing them.

**The `biff_changed_at_ms` rule.** `pr_reviews`, `review_messages` and `review_threads` have a `biff_changed_at_ms` column. Biff stamps the column when it writes one of these rows itself: a review it submitted, a message it published, edited, deleted or linked, and a thread it resolved or reopened. An import remembers when it started reading GitHub, and leaves alone every row stamped at or after that time. I.e. an import that started at 10:00 keeps a reply Biff published at 10:01, even though GitHub's answer doesn't include it. An import that skipped a row is incomplete: it doesn't record GitHub's `updatedAt` in `prs.conversation_pr_updated_at`, so the next refresh reads the whole conversation again. There is no PR-wide version.

**Review requests and archives are times.** `prs.review_requested_at_ms` is when GitHub last requested the reader's review. `GhClient` reads it from the PR's timeline in a second query after discovery. `pr_user_state.archived_at_ms` is when the reader archived the PR. Archive first removes the reader's request on GitHub, and saves nothing if that fails. When it removed a request, the archive takes GitHub's time for the removal. A request is outstanding while it is newer than the reader's latest review and the archive (`queryViewerRequestedAt`). So a request GitHub makes after the archive wakes the PR, and a refresh that started earlier can't undo a review or an archive. Approvers are each reviewer's latest APPROVED, CHANGES_REQUESTED or DISMISSED review among the saved reviews. After Biff submits a review, it saves GitHub's receipt and refreshes the PR rather than guessing the review decision.

**Publication happens at most once.** `Publication` (`reviews/publication.ts`) posts comments and reviews. The browser gives each submission an ID (`submissionId`). A retry while the first attempt is in flight joins it. After that, the ID's hidden marker in the comment body lets a retry find what GitHub already accepted (`findPublishedComment`, `findSubmittedReview`), even after a restart. A review write can fail after GitHub accepted it: the connection drops, GitHub answers with a 5xx, or `gh` times out. Then `Publication` looks for the receipt at once. If it finds none, it reports the review as unconfirmed rather than rejected, and Retry looks again before it submits. The conversation import also reads the marker. When an inline comment's marker names an unpublished Biff message with the same text, the import links the two. So a publish whose response was lost still gets its receipt.

**Viewed is push-only.** `reviews/reviewProgress.ts` sets GitHub's Viewed checkbox when an approval batch completes a PR file. It clears the checkbox when removing an approval leaves the file incomplete. Biff never reads Viewed back. If the push fails, Biff keeps the approvals and reports the failure. Retry reapplies the approvals and checks the latest comparison again. On each attempt, Biff skips the GitHub update if the comparison is unavailable or its head differs from the one the reader saw. Saving progress in a local review never pushes.

**One sync per PR.** `PullRequestSync` brings a PR's comments, threads and follow-ups up to date, for both the inbox and the PR page. Syncs of one PR run one at a time (`github-read:<alias>`), and share `prs.conversation_pr_updated_at`, so neither downloads what the other just saved. A sync skips the conversation download when GitHub's `updatedAt` hasn't moved since the last complete import. It still downloads after a failed refresh, when the browser forces a refresh, or when Biff restarts as another account. On GitHub, editing a line comment or resolving a thread doesn't move `updatedAt`. So a page refresh of an unchanged PR still reads its review threads: it saves their resolutions, and downloads the conversation if someone edited a line comment. The inbox skips that read, because it would add a request for every open PR. Resolving a GitHub thread, and flagging one for follow-up, still download the conversation on their own (`refreshConversation`). Each sync passes its copy of the PR to `ThreadSync`, which makes no request when it already saved that comparison. For a new PR or a push, `ThreadSync` downloads the diff and the commits, and classifies the hunks, then reads the PR once more. It does this for every open PR, so each one is ready to open. It skips a finished PR, unless the PR has threads or hunks in Biff, or Biff follows the reader's review of it. If the author pushed again meanwhile, it starts over instead of saving an outdated head.

**Refresh scheduling.**

- **One scheduler.** `PullRequestSync` decides when to refresh saved PRs. The inbox and the PR page read them from SQLite. Each read calls `refreshStaleTabs` or `refreshIfStale`, which starts a refresh if the data is old. After a refresh fails, Biff waits 2 minutes before it refreshes that tab or PR on its own again.
- **Inbox.** A tab is due when its saved list is at least 2 minutes old. Each `inbox.list` call checks both tabs, so an open inbox refreshes about every 2 minutes. A timer also checks every 2 minutes, even with no browser open. A refresh saves the list just after the timer fires, so the list isn't quite 2 minutes old at the next check. Without a browser, a tab therefore refreshes about every 4 minutes. Each refresh reads up to four pages of 25 search results, plus every other open PR in the tab. It skips manually archived PRs that are missing from the search results, unless the reader retries while viewing Archived. It syncs at most three PRs at once.
- **Finished PRs.** The inbox reads a merged or closed PR less often as it ages (`isFinishedPrDue`). The wait is 1/24 of the time since the PR closed, and at least 30 minutes. I.e. an hour after a day, and 14 hours after two weeks. After 90 days the inbox stops reading the PR, and only opening it refreshes it. Each refresh reads at most 25 finished PRs per tab, starting with the one checked longest ago. Retry while viewing Archived skips the wait and the limit of 25. Each refresh reads every open PR, however old.
- **PR page.** `pr.metadata`, `pr.status` and `pr.conversation` answer from SQLite at once, with a `RefreshState` that says when the data was last refreshed, whether a refresh is running, and its last error. A missing resource, or one at least 1 minute old, starts one shared background refresh for the PR. `prs.refresh_error` holds the last error for both the inbox and the PR page. Retry in Activity passes `refresh: true`, which skips the wait. The browser polls these reads every 3 seconds, or every second while a refresh runs, and not at all in a hidden tab. An open page learns of a push from these refreshes, and then offers to reload. The diff of one commit and the full text of a file always come from GitHub.
- **PR stack.** `pr.stack` answers from SQLite, with each PR's hunk progress and unread threads, and the browser polls it like the PR page's reads. A PR refresh above also reads the repository's open PRs from GitHub in the background, at most once every 2 minutes per repository, and saves them all in `prs`. It needs them all because the inbox's searches miss some stacked PRs, such as a teammate's draft. The inbox lists only the PRs in `inbox_tracked_prs`, so these don't appear there. While the list is open, the browser also polls each neighbor's `pr.status`. When a neighbor's saved status is missing or at least 1 minute old, that poll refreshes the neighbor from GitHub. The stack and the inbox show the same unread count (`unreadThreadCount`). It includes agents' replies in Biff, and counts each general comment as its own thread.

## 6. Client structure

`src/client/app/main.tsx` routes with Wouter to the inbox (`prs/inbox/PullRequests.tsx`), working copies, and the two review pages, `PullRequestReview.tsx` and `WorkingCopyReview.tsx`. Both review pages render `viewer/Viewer.tsx`, which draws diffs with Pierre Diffs. `WorkingCopyCollaboration.tsx` shows an agent session on the same viewer.

**Loading.** `useResource` (`resources/resource.ts`) keeps one component's copy of server data. A resource with `load` reads once. A `cached` resource reads PR data the server answers from SQLite, and polls it as described above. A read that overlaps one of the resource's own writes doesn't replace its data, so a poll can't briefly undo a change. Two components that show the same data load it separately (TODO F4).

**Saving.** Writes follow AGENTS.md: show the change, send it without waiting, and on failure reload the server's data and offer Retry. `useResource().mutate(label, update, send)` does this for a resource's own data. `backgroundWrite` (`resources/backgroundWrite.ts`) does it for every other write. The browser doesn't queue, coalesce or order writes. Appends, such as a new comment or reply, carry a submission ID the server deduplicates, so Retry can't post twice. The browser holds unsent writes only in memory, so the page warns before unloading while one is saving or has failed.

**Activity.** Activity lists the reads and writes that are running, and failures with a Retry button. One store, `activities` in `resources/activity.ts`, holds every entry: `useActivity` reports reads, and `backgroundWrite` adds writes. Each entry carries an Activity key built by `activityKeys` (`resources/activityKeys.ts`), such as `github-comments:acme/app/12`. An open dialog claims keys through `ModalHeader`'s `activityKeys` prop and shows those entries in its own header; the page header shows the rest. When two open dialogs claim a key, the one opened last shows it.

**Pending reviews.** `usePendingReview` (`reviews/usePendingReview.ts`) saves the whole pending review 300 ms after the reader stops typing. Each save carries the browser's edit time as its version, and the server ignores a save older than the one it holds, so the last save wins, even across tabs. Until the server confirms the newest edit, the browser keeps a copy in `localStorage`. Publishing locks the pending review until the request ends: success clears what was sent, and failure unlocks it with Retry.

**The viewer and navigation.** Navigation has four parts:

- `navigation/viewerNavigation.ts` is a pure model, `ViewerNavigation`. It holds the open file, the cursor as a source line (`ReviewLine`), a requested line it hasn't placed yet, a pending scroll for the viewport, and which hidden lines are shown. Every transition is a function of the model and the review's structure.
- `viewer/useCursorScroll.ts` marks the cursor's row and scrolls when the model asks. It never moves the cursor.
- `viewer/useTouchCursor.ts` moves the cursor to a visible line when a touch scroll takes it off screen. The bottom bar (`viewer/TouchControls.tsx`) acts on the cursor, so the cursor must stay in view.
- `navigation/useReviewNavigation.ts` reads where a review opens, records jumps in browser history, and keeps the file in the URL.

`Viewer.tsx` still coordinates progress, comments, source loading, search and rendering (TODO F5).

**Live updates.** The local discussion and agent sessions stream over SSE as tRPC subscriptions (`review.discussionUpdates`, `agentSessions.updates`). A hidden tab closes its streams, and the server sends the current state when the tab reconnects. Agents long-poll `agentSessions.wait`, which answers within about 25 seconds. The inbox polls `inbox.list` every 3 seconds, but waits for a slow answer before it polls again. Each poll sends the version of the browser's list, and the server leaves the PRs out of its answer when that version is current. The list has archived PRs only while the reader views Archived or All. Progress and follow-ups reload on focus, and when a tab saves them it tells the other tabs through a `BroadcastChannel`. Saving comment reads tells the inbox the same way.

## 7. Testing

- **Unit** (`test/unit/`, `bun test`) covers procedures and domain code over real SQLite and real jj and Git repositories. `testServices` builds services the way the daemon does, and `FakeGitHub` stands in for GitHub as state, so a test checks what GitHub ends up holding.
- **Browser** (`test/browser/`, Playwright) drives the real UI. Each worker starts a real Biff server (`test/support/browserServer.ts`) with `FakeGitHub` and `FakeWorkingCopyProvider`, and resets it before each test. Tests arrange data through the real API and the test router (`test/support/testRouter.ts`), which only creates, reads, updates and deletes one kind of thing. There are no seed procedures and no shared fixtures that encode use cases.
- **E2E** (`test/e2e/`, `bun test`) starts a server in process over real jj repositories, which the browser suite fakes. It covers local reviews and agent sessions end to end, such as comments surviving a daemon restart and an agent session's stream reconnecting.
- **Architecture** (`test/unit/architecture.test.ts`) checks table ownership, store names and the import rules. It allows no exceptions.

CI runs format, lint, the build, `bun test`, and the browser suite in four shards. See [test/README.md](test/README.md) for where a new test belongs.

## 8. Decisions

- **One user, one process, no multi-tab guarantees.** Biff serves one reader, so it uses in-process queues instead of locks and has no accounts. Two tabs editing the same thing get "last save wins", and the next reload shows what the server saved. Offline browser writes are out of scope.
- **tRPC and ArkType for the API (December 2026).** Browser tests once stubbed untyped JSON, and changed endpoints failed weeks later as timeouts. Typed procedures make a changed contract fail `tsc`. The browser imports only the `AppRouter` type. Joist, GraphQL and Apollo are not planned.
- **Answer from SQLite, refresh from GitHub in the background.** By default, a page shows what Biff already saved, and a background refresh brings it up to date. A read that waits on GitHub is an exception, decided case by case. The main ones are the diff of one commit, and a PR that Biff hasn't synced yet.
- **Plain optimistic mutations, no browser queue.** Each write shows at once, and a failure reloads the server's state. This replaced per-feature save queues and acknowledgement tracking. Typed text stays safe another way: a composer keeps its text until the server answers, and the pending review keeps a browser copy.
- **Per-row change stamps instead of versions.** A PR-wide version and guards such as `activityVersions` used to order GitHub responses against Biff's writes. Now each response saves what it read and skips only the rows Biff changed after it started reading.
- **Times instead of transitions.** Comparing request, review and archive times needs no record of what the inbox saw before, and a slow refresh can't undo a newer action.
- **Viewed is push-only.** Biff's progress is per hunk and GitHub's Viewed is per file. Reading Viewed back would let a coarse remote flag overwrite finer local state.
- **Hunks are identified by content.** Approvals match a hunk's text across pushes, so moved or re-indented code keeps its progress. Biff stores hunks, not diffs: it rebuilds a PR's saved diff from them.
- **The cursor is a source line.** Loading full source and opening folds renumber the diff's rows, but a file's line numbers stay put. So the cursor, history entries and comment jumps all name a `ReviewLine`.
