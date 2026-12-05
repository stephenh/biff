# Biff architecture: current state and true north

Reviewed against the working tree on **2026-10-25**, including the backend thread-action, hunk-approval storage, derived file completion, and optimistic progress refactors. This is a code-based design review, not a claim that every behavior has been exercised. Implementation work is tracked in [TODO.md](TODO.md).

## Executive assessment

Biff is a useful single-user application with substantial domain behavior, built on a small local-daemon stack. Its strongest architectural choices are durable review identity, immutable code snapshots, explicit publication, recoverable GitHub comment receipts, and a shared optimistic-save mechanism.

Its principal weakness is **inconsistent ownership**. The same product operation can follow different rules depending on which screen or API path invokes it. Persistence, domain policy, external integrations, and HTTP handling are often mixed together. React components compensate with independent caches, queues, and refresh events.

The target is a **domain-oriented modular monolith**:

- Backend domain operations own invariants, permissions, durable state, and external-write recovery.
- Frontend features own immediate interaction, drafts, optimistic presentation, and rendering.
- Transport and persistence support those responsibilities; they do not define them.
- One operation has one authoritative implementation across browser, CLI, agent, and worker entry points.

Joist/GraphQL/React is a plausible eventual implementation of this design. We should adopt the domain modeling, explicit relationships, typed contracts, and thin transport boundaries now. An ORM/API migration is not required to make these improvements, and Apollo is not a prerequisite for optimistic UX.

## 1. Current runtime and trust boundary

```text
React SPA ─────────── JSON HTTP / SSE ───────────┐
Biff CLI / agent adapter ─ HTTP / long polling ─┤
                                               v
                                      Bun daemon (one process)
                                      HTTP routes + services
                                        /             \
                                  SQLite/WAL       jj / gh subprocesses
                                                     /        \
                                             working copy     GitHub
```

- `server/index.ts` builds every service with `createServices` (`server/services.ts`), starts background polling, and serves the API and built SPA on `127.0.0.1:4567`. On SIGTERM or SIGINT it stops polling, waits up to ten seconds for admitted work, and closes SQLite. Tests build the same services through `testServices`, so none can leave a service out.
- `bin/biff.ts` registers local working copies and starts or reuses a daemon. The deployed instance uses the systemd user service instead; see [deploy/README.md](deploy/README.md).
- `server/commands.ts` executes argument arrays directly, captures output, and imposes a 60-second timeout. GitHub credentials stay with `gh`.
- `server/api.ts` checks the request host, configured public origin, and cross-site headers. This is a trusted single-user daemon, not a multi-user application with authenticated domain principals. The public deployment relies on its reverse-proxy/access boundary.
- SQLite lives in `$BIFF_DATA_DIR/inbox.sqlite`. There is one shared `Storage` connection in production. Process-local queues assume a single daemon writer; WAL does not turn those queues into distributed locks.
- [CLIENT_WORKSPACES.md](CLIENT_WORKSPACES.md) describes a future working-copy-provider design. It is a proposal, not the current runtime.

## 2. Backend architecture today

### Module map

| Module                                            | Actual responsibility                                                                                                                                             |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `server/api.ts`                                   | Routing, origin checks, parsing, validation, response mapping, plus several domain workflows and thread serialization                                             |
| `server/discussionApi.ts`                         | Local thread commands, anchor validation, publication orchestration, GitHub edits/resolution, SSE                                                                 |
| `server/trpc/agentReview.ts`                      | Agent-session procedures for the CLI, the OpenCode plugin, and the collaboration view: session commands, local comment creation, and some duplicated thread rules |
| `server/discussionActions.ts`                     | Local thread commands shared by standalone and agent-session routes: create, reply, edit/delete, resolve/reopen, publication, and human read receipts             |
| `server/progress.ts` (`Progress`)                 | Reviews, alias discovery/merge, progress, follow-ups, discussions, read receipts, publication coordination, GitHub file-review bookkeeping                        |
| `server/agentSessions.ts` (`AgentSessions`)       | Agent sessions, delivery cursors, shared-discussion projection/merge, notifications, long polling                                                                 |
| `server/inbox.ts`                                 | Cached PR queues/activity, tracking, personal state, undo, auto-archive policy, refresh coordination                                                              |
| `server/github.ts`                                | `gh` adapter, REST/GraphQL calls, permissions, publication deduplication, review preflight, and some cache/policy behavior                                        |
| `server/pullRequestReads.ts`                      | SQLite-backed overview/status/conversation queries, per-PR background refresh deduplication, last-good snapshots and retry feedback                               |
| `server/workspaces.ts`                            | Workspace registrations, JJ queries, bookmark/base selection, immutable source loading                                                                            |
| `server/githubViewedSync.ts`                      | Daemon-driven reconciliation of Biff progress to GitHub Viewed, persisted acknowledgements/errors on the existing review record                                   |
| `server/storage.ts`                               | SQLite schema setup/evolution, connection ownership, asynchronous serialization                                                                                   |
| `server/hunkApprovals.ts`, `server/migrations.ts` | Targeted approval persistence and ordered upgrades from legacy JSON progress                                                                                      |
| `server/discussionThreads.ts`                     | Relational threads, messages, logical hunks, anchor evidence, and current attachments                                                                             |
| `server/threadSync.ts`                            | Review-draft admission, GitHub thread import, exact-hunk re-anchoring, and publication coordinates                                                                |

These are concrete service classes and functions, not a layered entity model. `Progress` is effectively the review domain and repository combined. `AgentSessions` owns agent sessions, which attach to the reviews that `Progress` stores.

### The domain model hiding inside the implementation

| Concept                            | Identity and duration                                                                                       | Current storage/source                                                               |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Workspace                          | Registered working-copy ID/path                                                                             | `workspaces`                                                                         |
| Review (logical)                   | Opaque review ID; spans related commits and may link local work to a PR                                     | JSON in `review_records`                                                             |
| Local lookup / alias               | Bookmark lookup selects a review; aliases address the canonical review                                      | `local_reviews`, `review_aliases`                                                    |
| Review snapshot                    | Immutable base/head, file versions, and selected change range; distinct from the review                     | Response DTOs and agent-session snapshots                                            |
| Hunk/non-text approval             | Content identity within a review; coordinates disambiguate duplicate edits                                  | `hunk_approvals`; file completion is derived                                         |
| Thread/message                     | Stable UUIDs owned by the review; local, review-draft, or imported GitHub thread                            | `review_threads`, `review_messages`; local threads are projected into agent sessions |
| Logical hunk / anchor              | Content identity plus a side-relative line offset; original evidence survives head changes                  | `logical_hunks`, append-only `thread_anchors`, mutable `thread_attachments`          |
| GitHub thread/comment              | GitHub identities and permissions; Biff may attach the thread elsewhere without changing GitHub coordinates | GitHub plus message-level publication receipts and Biff attachments                  |
| Review draft                       | PR-wide summary and optimistic concurrency version; comments are independent threads                        | `review_draft_state`; browser copies provide unsaved-text recovery                   |
| Comment read receipt               | Exact message identity, not a thread-wide read bit                                                          | `ReviewRecord.commentReads`                                                          |
| Follow-up                          | Personal flag on a block or canonical thread                                                                | `ReviewRecord.followUps`                                                             |
| GitHub file-review synchronization | Head/file classification, last acknowledged remote state, errors                                            | `ReviewRecord.githubFileReview`; no standalone `viewed_sync` table                   |
| Agent session                      | Conversation attachment, delivery sequences/acknowledgement, expiration                                     | `sessions`                                                                           |
| Inbox                              | Cached remote facts plus separate personal decisions                                                        | `prs`, `queues`, `inbox_tracked_prs`, `pr_user_state`, `undo`, `preferences`         |

The important distinction is **logical review ≠ code snapshot ≠ agent session ≠ GitHub PR**. A bookmark name is a lookup, not durable proof of identity. A GitHub Viewed flag is a coarse remote projection, not a replacement for content-based Biff progress.

### Persistence and concurrency

`Storage` uses WAL and short SQLite transactions. Nested domain objects are mostly JSON row payloads. This is a reasonable small-app starting point, but relationships and invariants largely exist in application code rather than schema constraints.

`Progress.transaction()` currently loads the complete review registry, approvals, and aliases, runs an asynchronous callback, and writes changed rows in a SQLite transaction. Several reads use this path and can allocate a review. Approval reads and batch writes now use targeted queries instead; approval reads do not allocate a review. The `progress` serialization key still protects both paths. A callback that awaits GitHub does not hold a SQLite transaction open, but **does hold the application-wide progress queue**.

**Review IDs and aliases.** A request names a review by an alias: `owner/name/12` for a PR, or `jj/<workspace>/<review>` for a local review. `review_aliases` maps each alias to a `reviews.id`, which server code types as `ReviewId` so an alias cannot be passed in its place.

- Procedures look the ID up once and pass it to storage functions. `findOrCreateReviewId` (writes) and `findReviewId` (reads, which never allocate a review) live in `server/trpc/refs.ts`.
- Linking a PR to a local bookmark merges the PR's review into the bookmark's and deletes the PR's row. If that happens after a procedure's lookup, the `reviewMerges` middleware answers a conflict to reload, and a retry finds the surviving review.
- Some work spans GitHub calls, or must not allocate a review until it commits. It stays keyed by alias and looks the ID up inside each transaction:
  - discussion edits and publication (`updateDiscussion`)
  - Viewed sync
  - PR attention (`reviewChanges`, keyed by `pr`)
  - reconciliation jobs

Other coordination is separate: session writes share the `sessions` queue; GitHub thread commands use a map in `createApi`; publication and Viewed synchronization use their own maps. These locks do not form one canonical per-thread command boundary. `Progress` instances sharing a `Storage` also share discussion listeners, so inbox synchronization wakes attached browsers and agents.

Review/session mutations can update the durable discussion and then save the session in separate commits. Recovery/projection can repair some differences, but this is not an atomic unit of work spanning both records.

### External state and jobs

- GitHub owns remote PR facts, published content, and actual thread permissions/resolution. Biff owns local notes, review intent, personal inbox decisions, receipts, and synchronization intent.
- Comment publication stores intent and uses stable hidden markers to recover remote success after a lost response. This is a useful pattern to preserve.
- The Viewed worker polls registered review state every 15 seconds, imports remote marks when preparing a new head, and persists acknowledgements/errors. PR progress mutations wake it; linked local changes are found by polling.
- Review loading fetches a live, SHA-pinned diff and starts progressive reconciliation in the background. Progress/draft/local-discussion reads can await shared prerequisites; cached metadata/status/conversation reads do not await reconciliation or remote writes.
- Viewed synchronization compares local intent with its last acknowledgement; it does not continuously reread same-head GitHub changes. Import/conflict policy and head/base races need explicit treatment.
- Inbox discovery starts with the daemon and runs every two minutes, with browser reads able to recover stale queues between ticks. Open tracked PRs stay monitored. Routine refreshes rotate at most 25 completed PRs per queue, with a thirty-minute minimum between checks. Explicit history refresh can include manual archives; ordinary polling does not.
- Discovery reads up to four 25-result pages rather than one expensive 100-result query. Safe GitHub reads retry transient HTTP 500/502/503/504 responses with increasing delays and jitter, bounded to three attempts; writes do not inherit those retries. Retry/failure logs identify the operation, attempt and request duration. Tab focus reads local queues without bypassing backend refresh deadlines or failure cooldowns.
- PR metadata, status and conversations are SQLite-backed reads. Stale/missing resources admit one background refresh per PR; uncached responses are HTTP 202, not fabricated empty conversations. Resource failures retain saved content and retry feedback. Canonical messages hold text, GitHub-only context supplements their coordinates, and thread rows hold remote capabilities. Cached capabilities are scoped to the authenticated viewer; mutations still validate live GitHub permissions.
- SSE delivers discussion/session snapshots; session long polling separates delivery from acknowledgement. Mounted PR resources poll local snapshots, stop polling hidden tabs, and use explicit POST refresh requests for Retry. Complete conversation versions prevent older reads from undoing acknowledged resolution.

### PR refresh categories and policies

- **Open authored, review-requested, and tracked PRs:** The daemon checks every two minutes and refreshes stale queues, even without a browser open.
- **Completed PRs, including automatic archives:** Routine refreshes check each no more often than every thirty minutes, rotating through at most 25 per queue per cycle. Larger histories take longer to rotate.
- **Manually archived PRs:** Excluded from routine checks when absent from discovery. A newly outstanding review request can restore one; an explicit history refresh can include manual archives.
- **PR currently open in Biff:** Overview, status, and comments read SQLite immediately and request a shared background refresh when missing or older than two minutes. Visible tabs poll SQLite every three seconds, or every second while refreshing. Diffs and source still load from GitHub.
- **Displayed comparison changed:** The top-nav cloud turns amber with an exclamation badge. Open Activity and choose **Reload review** to load the latest comparison; saved comments remain. Reload is disabled while saves are pending/failed or line-comment text has not been saved or cleared.
- **Tab focus or browser reload:** Cached PR resources respect freshness deadlines and failure cooldowns; neither action forces their refresh. Reloading a diff still uses its live GitHub loading path.
- **Explicit refresh in the UI:** Open the Activity indicator and click **Retry** on a failed operation. There is no always-visible Refresh button or refresh shortcut on the PR dashboards. Retrying the inbox while viewing Archived includes archived history.
- **Explicit queue refresh API:** `POST /api/inbox?view=authored` or `?view=requested`. Add `&archived=1` to include all saved history in that queue, bypassing the routine 25-completed-PR cap.
- **Explicit single-PR refresh API:** `POST /api/github/pr/{owner}/{repo}/{number}/{metadata|status|conversation}`. Explicit requests bypass freshness deadlines/cooldowns, join existing in-flight work, and return immediately while GitHub refreshes in the background.
- **Not implemented:** A faster 30–60-second active-review tier, separate follow-up priorities, or notification/webhook-triggered refreshes.

## 3. Frontend architecture today

### Composition

`src/main.tsx` provides Wouter routes, reading settings, global Activity feedback for loads and writes, and an error boundary. `WorkspaceReview.tsx` and `PullRequestReview.tsx` load workspace and PR data and wire feature adapters into `Viewer.tsx`; both lay out their page with `ReviewPage`. `WorkspaceCollaboration.tsx` attaches agent sessions to the same viewer.

`Viewer.tsx` is the major integration point: patch parsing, progress, follow-ups, file and line navigation, URL state, source hydration, comment jumps, search, import/deletion expansion, animation, and rendering. Pierre Diffs supplies the diff rendering/highlighting substrate. Modules such as `DiffSurface`, `diffViewport`, `importGroups`, and `navigation` encapsulate parts of the renderer, but the viewer still coordinates many independent lifecycles.

Comment surfaces adapt local, GitHub, and session data into `LineThread` UI models. `FileComments`, `PullRequestComments`, and the composers share presentation primitives, but not all command implementations. `ModalHeader`, shortcut scopes, and native dialog ownership are useful established conventions.

### Four kinds of state

| State                      | Current examples                                                             | Intended owner                                                                                       |
| -------------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Authoritative domain state | Progress, receipts, threads, follow-ups, inbox decisions                     | Backend; FE holds a projection                                                                       |
| Pending intent             | Comment submissions GitHub has not acknowledged yet                          | `commentPublications` until GitHub acknowledges them and a cached read includes them                 |
| Drafts/preferences         | Unposted composer text, typography; browser recovery copies of review drafts | Composer/preferences remain browser-local; saved review comments and summaries belong to the backend |
| Interaction/render state   | Focus, selected line, scrolling, peeks, folded regions, open panel           | FE component/controller; URL where navigation should be shareable                                    |

The source diff is immutable input. A hydrated renderer object is not a new authoritative review snapshot. Async parsing/hydration must not restore obsolete navigation or selection.

### Loading, caching, and optimistic saves

- `src/api.ts` owns component-local acknowledged snapshots through `useResource`. Reads, mutation receipts (`setData`), and stream updates use the same reconciliation policy. Same-resource refreshes retain data; changing the source clears it and invalidates old setters. A read started before a local acknowledgement cannot replace it. Versioned resources also reject older or unversioned snapshots through `latestVersion`. Its generic return type remains a cast, not runtime contract validation.
- Conversations, local discussions, progress, and follow-ups use that resource snapshot instead of a second `saved`/`updated` copy. Feature code still owns domain projections: publication receipts bridge lagging cached comments, local discussions compare revisions within their canonical owner, and progress merges independent file acknowledgements. Inbox requests retain their own sequencing and include the archive filter in resource identity.
- `resourceEvents.ts` shares focus, visibility, polling, and broadcast refresh wiring for inboxes, progress, follow-ups, and comment-read receipts. Notifications reach same-tab readers through a window event and other tabs through a tagged broadcast; the sender's broadcast is ignored locally to avoid a second fetch. These signals request quiet local reads, not forced GitHub refreshes.
- Refresh uses a mixture of polling, focus listeners, SSE, DOM events, and `BroadcastChannel`. These are useful delivery mechanisms but do not provide a shared authoritative cache or uniform stale-response policy.
- Writes follow the plain convention in `AGENTS.md`: show the change, send the mutation without waiting, and on failure reload the server's state and offer Retry in Activity. `useResource().mutate` does this for a resource's own data, and `backgroundWrite` for anything else. The browser does not queue, coalesce, or order writes. A read that overlaps one of a resource's writes does not replace its data, so a poll cannot briefly undo the change; the write's answer, or the reload after it fails, is newer.
- Pending writes are **in memory**, not a durable offline outbox. Closing/reloading the page can lose unacknowledged operations; the warning is intentional. Review drafts are the exception: their browser copy survives a reload and is saved again.
- Progress, seen hunks, comment reads, follow-ups, inbox triage, thread resolution, and thread re-anchoring use this convention. Each thread's owner saves its resolution: the conversation for GitHub threads and PR comments, the local discussion for local threads, and the agent session for its threads.
- Publishing a comment or review is an append. `commentPublications` shows a submitted comment as saving, then failed or published, and bridges cached reads that do not include it yet. Each submission carries an ID the server deduplicates, so Retry cannot post twice. A later published review retires an older failed submission it covers, whose Retry would otherwise publish its comments again.
- The review draft saves the whole draft shortly after the reader stops typing. Each save carries the time it was made as its version, and the server ignores a save older than the one it holds, so the browser does not order saves and the last save wins across tabs. Until the server confirms the newest edit, the browser keeps a copy, so a failed save or a closed tab cannot lose text. Publishing a review locks the draft until the request ends; success clears what was sent, and a failure unlocks the draft with Retry in Activity.
- Composers that must stay open until the server answers, such as editing a comment or saving a local reply, keep their text and report through `backgroundWrite`. Their Retry resends the failed write. `writeReceipts` in `backgroundWrite.ts` holds every write's Activity entry and drives the unsaved-work warning.
- Resource keys and Activity scopes use the review's alias (`shared/reviewAlias.ts`), such as `acme/app/12/progress`. A local review, its linked PR, and an agent session can share one durable entity but have different aliases.

Keep navigation and selection in React, recoverable text in draft stores, and server state in the resource that loaded it. Do not add a second server snapshot to a feature hook to compensate for read races.

## 4. Responsibility rules (the target contract)

| Concern           | Backend responsibility                                                                                       | Frontend responsibility                                                             |
| ----------------- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| Identity          | Resolve canonical review/thread/message IDs and aliases                                                      | Use returned IDs; retain route/source context separately                            |
| Snapshot validity | Validate base/head, source membership, anchors, and content identities                                       | Send the exact displayed snapshot; explain stale-snapshot errors                    |
| Permissions       | Enforce author/actor and GitHub capabilities                                                                 | Hide/disable unavailable actions; never make enforcement optional                   |
| Read state        | Persist exact displayed-message receipts and bot policy                                                      | Decide when the reader explicitly acknowledges; preview only those IDs              |
| Resolve/complete  | Execute combined domain effects; owned completion may resolve when permitted                                 | Optimistically preview, advance immediately, retain retry intent                    |
| Hunk completion   | Own per-hunk reviewed state; derive file completion from its hunks; a file-level action batches hunk updates | Select the target and preview those hunk updates and derived file state immediately |
| Follow-up         | Persist flag and coupled completion as one command                                                           | Preview both effects and retain selection on failure                                |
| Publication       | Validate snapshot, deduplicate submission, recover remote receipts                                           | Preserve each submitted draft and show pending vs published honestly                |
| External sync     | Persist intent/status, schedule/retry, reconcile remote acknowledgements                                     | Display status and request retry; mounting a screen must not perform the job        |
| Inbox             | Own eligibility, read/activity policy, archive/snooze/undo and refresh policy                                | Filter/sort presentation, keyboard focus, stable row order                          |
| Agent delivery    | Own session attachment, cursor ordering, acknowledgement and replay semantics                                | Agent adapter transports feedback; UI displays shared discussion                    |
| Rendering         | Supply immutable inputs and domain classification                                                            | Own pixels, virtualization, selection, focus, URL navigation, animations            |

Shared pure code is appropriate for deterministic projections and optimistic previews. Sharing a function does not give the browser authority to invent its inputs or bypass server validation.

### Progress: hunks are authoritative; files are derived

The browser calculates hunk identities and submits reviewed/unreviewed state; file actions batch the displayed hunks. The backend validates payload shape and review scope and persists the batch atomically. It does not reconstruct the diff for each write. Approvals belong to the durable review and match content across diff versions. Comparison receipts, signing keys, and review-version records are unnecessary for this contract.

The target model has one reviewed yes/no value per reviewable hunk. Here, “hunk” means Biff's individual change block, which can be smaller than a Git `@@` section. A file is reviewed when all its reviewable hunks are reviewed. There is no independent Biff file approval that can override an unreviewed hunk.

Persist **approvals**, not hunks: move the existing approval fields (`path`, content `hash`, duplicate coordinates, `head`, and `reviewedAt`) into a dedicated `hunk_approvals` table owned by the canonical review ID. A matching row means reviewed; absence means unreviewed. Reconstruct hunks from available diffs and retain the existing content-matching semantics. Do not add stored hunk content or retained diff snapshots for progress tracking. If an old comparison can no longer be loaded, report that limitation rather than silently applying its action to the latest diff. Existing agent-session snapshot storage is a separate concern; this decision does not introduce a new historical archive.

- **Mark file reviewed** means mark all its reviewable hunks reviewed in one operation.
- **Mark file unreviewed** means clear those hunk approvals in one operation.
- Changing one hunk affects that hunk's approval and the derived file result. Unchanged hunks retain approval under the content-matching rules.
- GitHub's Viewed flag is an external projection of the derived file result. Its last acknowledgement/error is synchronization bookkeeping, not another Biff review decision. Importing a GitHub Viewed mark must translate into hunk approvals for the corresponding comparison.

Binary changes, renames, and mode changes have no text hunk to approve. So each such file gets one `metadata` review unit (`kind: "metadata"`), separate from its text hunks and included in the file action. Its identity captures the non-text change; binary/no-text units include blob evidence (or the head when blob IDs are absent). Text edits do not invalidate an unchanged rename/mode approval. Files with no reviewable units are complete; generated-file exclusions remain policy-derived. Non-text units are currently controlled through the file checkbox rather than a separate hunk UI.

There is no whole-file identity: a review unit is either a text hunk or a `metadata` unit, and the API rejects anything else.

### Discussions: thread identity is not a GitHub coordinate

Saved review comments are relational threads, not per-commit browser draft blobs. A thread anchor links to a logical hunk and records a LEFT/RIGHT offset, selected text/range, and original snapshot evidence. Explicit re-anchoring appends evidence; automatic following updates only the current attachment. No retained whole-diff archive is needed.

PR synchronization notices changed head/base comparisons and matches the same semantic change fingerprints used by review progress. Unambiguous matches follow line shifts and leading-space/tab indentation changes; fingerprints retain all other whitespace and line boundaries. Selected text must also agree apart from indentation when following a matching hunk. When neighboring edits change a fingerprint, unique exact selected text in the same file (including a recorded rename) can recover the attachment. Missing, changed, or ambiguous selected code leaves the thread visible as needing re-anchoring in Comments. Draft text is persisted before fetching historical diffs, and publication admits missing drafts before translating their locations. A head change never deletes its text. A second metadata check prevents a slow obsolete comparison from installing stale locations.

The same attachment rule applies to imported GitHub discussions. Biff retains the original GitHub comment/thread IDs, links, permissions, and reply/resolve targets while showing its own current location. Moving an attachment inside Biff does not pretend to move the comment on GitHub.

Draft edits are optimistic and version-checked on the server. A stale tab cannot replace newer saved text. Browser-only legacy comments migrate additively with deterministic IDs and import receipts, so retries cannot resurrect submitted notes. Background review submission uses a stable retry marker; only acknowledged submitted text leaves the active draft. Unmatched comments remain unsent and visible, and an approval cannot silently omit them.

### Example: complete a thread

1. UI snapshots the displayed message IDs and immediately previews them read, advances focus, and previews resolution if eligible.
2. A typed command names the canonical thread, actor/context, displayed IDs, and submission identity where needed.
3. The application service resolves aliases and serializes against other commands for that thread, regardless of entry point.
4. Domain rules determine ownership/permissions and effects. The GitHub adapter performs a needed remote mutation; local receipts are committed with acknowledged local state.
5. The response includes affected canonical state, capabilities, receipts, and a revision. The shared FE resource layer applies it without replacing newer state for another entity.
6. A failure retains retry intent. A new reply never inherits the earlier displayed-message acknowledgement.

SQLite and GitHub cannot share a transaction. If GitHub succeeds and Biff loses the response or crashes before its local commit, recovery must inspect/retry idempotently. Do not describe that sequence as atomic remote-and-local persistence.

## 5. True north practices

### Domain-first backend, thin transports

Organize by recognizable concepts and use cases: reviews, snapshots/progress, discussions/publication, inbox, and agent sessions. Commands such as `completeThread`, `resolveThread`, `markFileReviewed`, and `publishMessages` should be callable without constructing a `Request` or running React.

HTTP handlers validate/translate wire input, invoke a command/query, and map errors/results. Domain operations enforce invariants. Repositories own SQL and atomic persistence. Adapters own JJ/GitHub protocol details. Workers call the same domain operations. Avoid generic CRUD setters for coupled behavior and avoid a forest of pass-through service/repository wrappers.

Suggested dependency direction (logical boundaries first, folders when useful):

```text
HTTP / CLI protocol / workers -> application commands -> domain policies
                                        |
                              persistence + external ports
                                        |
                               SQLite / GitHub / JJ adapters

React features -> typed API/resource layer -> server
React renderer -> pure snapshot/classification helpers
```

Neither server domain code nor contracts should import from `src/`. Shared classification should live in a browser-independent module, with renderer-specific coordinates added separately.

### Explicit identity and a real unit of work

Use canonical IDs for domain operations and queue keys. Keep route aliases and GitHub IDs as explicit references. Model relationships and lifecycle rules instead of inferring entity kinds from arbitrary string prefixes throughout the app.

Read only the necessary records; commit related local changes together. Keep network calls outside database transactions **and outside unrelated entities' serialization queues**. Resolve aliases before selecting locks. Define ordering/conflict behavior across tabs rather than assuming browser queues provide server concurrency control.

JSON columns are acceptable for cohesive snapshot/value data. Extract independently addressed or growing entities when their relationships, updates, or constraints justify it. Use versioned, testable migrations. Do not introduce a table merely because a worker needs bookkeeping; name and place state according to its domain lifecycle.

### Typed, versioned operation contracts

Define command inputs, runtime validation, result shapes, and structured errors centrally. Return the affected canonical projection with revision information. Expected conflict/permission/validation/upstream failures should not all become HTTP 400 strings.

Queries should normally be reads. Where loading discovers a review or refreshes a remote cache, make that boundary explicit and idempotent. A GET must never accidentally acknowledge human reading or publish content. Existing bot ingestion receipts are an explicit domain policy, not human read acknowledgement.

A single database snapshot can make local fields coherent; GitHub responses plus local receipts are not automatically a cross-system atomic snapshot. Define merge/revision semantics accordingly.

### One server-state and mutation model on the frontend

Keep one canonical resource view per entity and apply ordered acknowledgements there. Polling/SSE/focus/broadcast events trigger refresh or deliver versioned data; they should not each implement their own reconciliation policy.

Reversible actions update immediately and navigation does not await saves. A failed save reloads the server's state and stays visible with Retry. Appends carry a submission ID that the backend deduplicates.

Use typed intents, not JSON strings and random fields merely to force a value queue to behave like a command queue. Distinguish a pending preview, a Biff acknowledgement, and a GitHub acknowledgement in both contracts and UI.

Non-idempotent publication deserves explicit submission/recovery semantics; moving it to a background promise alone is insufficient. Durable browser offline queues are a separate product decision, not something this architecture currently promises.

### Observable, recoverable background work

Persist desired state and remote receipts with their owner. Schedule independently of mounted screens, bound concurrency, back off failures, and make retries inspectable. Reconcile stale snapshot/head/base changes and define what happens when a person changes the same flag directly in GitHub.

Shutdown should stop admission, stop timers, and drain admitted writes before closing storage. Log operation/entity context and distinguish loading failures, mutation failures, and synchronization failures.

### Small feature controllers, deliberate rendering complexity

Split the viewer by lifecycle and ownership: review resource/commands, navigation/selection, hydration, and renderer integration. Keep interaction state local where possible. Do not replace one giant component with a giant hook that has the same coupling.

Domain DTOs should not expose a renderer's mutable internal object graph. Maintain precise adapters for immutable diff input, source hydration, and render coordinates. Preserve current stale-render guards and real-browser coverage when extracting these pieces.

### Tests at the authoritative boundary

- Pure tests: identity matching, classification, unread policy, optimistic projections.
- Backend tests: real SQLite plus controllable external adapters; call actual application commands/API. Cover aliases, permissions, concurrency, lost responses, restart recovery, and atomic local effects.
- Browser tests: held requests, immediate state/navigation, rapid reversals, modal dismissal/remount, failed-save retry, and renderer focus/scroll behavior.
- A small end-to-end slice should use the real Biff API with fixture-backed GitHub. A browser mock that reimplements thread policy cannot prove the backend rule works.
- Test fixtures should share contract shapes, not reproduce production algorithms. Keep test ports/databases isolated from the live service.

## 6. Current architectural debt

These are observed code paths or design limitations, not hypothetical reasons to change stacks. The corresponding cleanup IDs are in [TODO.md](TODO.md).

| Finding                                                     | Evidence and consequence                                                                                                                                   | Cleanup       |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| Business rules still live in some transport handlers        | `api.ts` owns GitHub complete/resolve and `discussionApi.ts` owns publication; local resolution and edit/delete now use shared functions                   | B1            |
| Thread ownership cleanup is partial                         | Standalone and session resolve/reopen and edit/delete share implementations; reply/publication coordination remains separate                               | C1/B1         |
| Read snapshot contract is permissive                        | `receiptSnapshot(undefined, available)` acknowledges all fetched messages; general receipt POST validates shape, not membership                            | C2            |
| Broad registry lock and full-registry reads                 | `Progress.transaction()` scans all reviews even for common reads; remote work inside discussion edits blocks unrelated progress                            | B2            |
| Split session/discussion ownership                          | `AgentSessions.update()` merges copied threads, saves discussion, then saves session; rules and commits span two owners                                    | B3            |
| Shared classification still carries render coordinates      | Fingerprinting/import classification now live under `shared/`; `ChangeBlock` still combines domain identities and renderer coordinates                     | B4            |
| Progress intentionally accepts client-calculated identities | Backend validates payload shape and review scope, then atomically persists approvals; diff membership verification is not required                         | C3 (complete) |
| Multiple caches and invalidation conventions                | `useResource`, `useConversation`, `useLocalDiscussion`, receipts, inbox, broadcasts, and SSE each handle freshness differently                             | F4            |
| Resource identity follows aliases                           | Alias-keyed resources can show one linked review or thread differently in local, PR, and session views until each reloads                                  | F4            |
| Viewed worker is an initial implementation                  | Cached acknowledgements, awaited preparation, bypassing `/viewed` POST, fixed polling, and incomplete snapshot/conflict policy                             | C4            |
| Append retry guarantees vary                                | Local create/reply procedures accept a submission ID, but browser composers do not send one yet; whole-review submission needs explicit uncertain outcomes | C5            |
| Shutdown does not drain streams                             | Services are required and built once, with shutdown wiring; open live streams are cut off rather than drained                                              | B5            |
| Wire contracts and errors are ad hoc                        | Per-route parsing, `unknown` payloads, generic casts, broad 400 catch                                                                                      | B6            |
| Original schema evolution is still constructor logic        | Approval extraction uses an ordered migration; older schema detection/DDL/backfill remain in `storage.ts`                                                  | B7            |
| Viewer is a cross-feature coordinator                       | `Viewer.tsx` mixes domain mutations, route state, hydration, rendering, focus, search, and animation                                                       | F5            |
| Tests/docs have drifted from behavior                       | Browser expectations still reference old comment counts/toolbar labels; README still mentions filesystem progress storage                                  | Q1–Q2         |

## 7. Eventual Joist / GraphQL / React direction

The preference is for an application whose domain is easy to understand by reading explicit entities, relationships, operations, and typed client queries. That preference should shape today's boundaries.

- A future entity model could represent reviews, workspace associations, threads/messages, approvals, receipts, and agent sessions explicitly. Entity validations/derived values and a unit of work should replace scattered cross-record invariants, not merely wrap JSON blobs in ORM classes.
- GraphQL could replace transport DTO plumbing with a schema and generated operation types. Resolvers should invoke the same commands; mutations should express user intent and return changed state/capabilities, rather than exposing unrestricted entity setters.
- Do not route every piece of a large immutable diff through a normalized graph solely for consistency. Bulk patch/source loading can retain a dedicated transport if measurement justifies it.
- React remains the interaction layer. Select a query/cache integration based on stale-response correctness and optimistic behavior. Apollo's normalized cache does not automatically solve ordered writes, rollback, or durable external sync; an explicit mutation-intent layer may still be necessary.
- Joist adoption requires a separate storage/runtime/schema decision, migration plan, and recovery tests. GraphQL adoption requires an API contract decision. Neither decision should be smuggled into a cleanup ticket.

**Migration readiness is the near-term goal:** commands independent of HTTP, repositories independent of UI, explicit IDs/relationships, typed operation results, and tests at those boundaries. Then changing infrastructure is an implementation choice rather than rediscovering the business rules.

### Decision: tRPC and ArkType for the wire contract (December 2026)

This is the API contract decision above, and it addresses debt B6. GraphQL stays an option for later; it is not part of this step.

- **What:** procedures live in `server/trpc/`, validate input with ArkType 3 through Standard Schema, and serve `/api/trpc/*` behind the same host and origin checks as every other route. The browser calls them through `src/trpc.ts`, which imports only the `AppRouter` type.
- **Why now:** fixtures in browser tests stubbed URLs with untyped JSON. When endpoints changed shape, nothing failed until specs timed out weeks later. Router types now flow to the client and to the fake API in `test/browser/fixtures/fakeApi.ts`, so a changed procedure fails `tsc` instead.
- **Migration:** endpoints moved one group per PR. Each PR moved the server route, its client call sites, the bun API tests (to `createCaller` or the typed `apiClient`), and the specs that stub it (to the fake API).
- **Other clients:** the `biff` CLI and the OpenCode plugin use the same router through `bin/client.ts`. `biff` registers its working copy with `workspaces.add`, and `biff review` and the plugin call `agentReview.*`. The collaboration view follows a session with the `agentReview.updates` subscription.
- **What stays HTTP:** `server/api.ts` keeps two routes. `/api/health` lets the CLI find a running Biff, and its `version` (2 since agent reviews moved) lets an older daemon fail clearly. `<img>` tags in rendered Markdown load `/api/github/attachment/*`.
- **Live updates:** the local discussion streams over SSE as a tRPC subscription (`review.discussionUpdates`), through `httpSubscriptionLink`. Hidden tabs still close their streams, through `subscribeVisible` in `src/resourceEvents.ts`.
- **Unchanged:** reads still go through `useResource`, and writes through the background-save conventions in `AGENTS.md`. tRPC replaces the transport, not Biff's caching, Activity, or optimistic-save behavior.

## 8. How to use this document

For a new feature, identify its domain owner, command/query contract, canonical identity, snapshot rules, failure/retry semantics, and UI preview before adding effects or another cache. Apply these rules to touched flows; use TODO IDs for existing exceptions.

Read `README.md` for user behavior, `PR_STATUS.md` for inbox semantics, `AGENTS.md` for implementation/deployment conventions, and `TODO.md` for sequenced remediation. Update this document when a boundary or ownership decision changes, rather than leaving the target described as if it were already implemented.
