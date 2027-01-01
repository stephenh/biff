# Tests

Tests are grouped by what is real in them. Put a new test in the first directory that can prove the behavior.

| Directory  | Runner                              | What is real                                                                                              | What is faked             |
| ---------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------- |
| `unit/`    | `bun test` (`bun run test:unit`)    | Server procedures and domain code, SQLite, jj and Git repositories, `src/client/` and `src/shared/` logic | GitHub (`FakeGitHub`)     |
| `browser/` | Playwright (`bun run test:browser`) | The UI in Chromium, a Biff server, SQLite                                                                 | GitHub and working copies |
| `e2e/`     | `bun test` (`bun run test:e2e`)     | The UI in Chromium, a Biff server, SQLite, jj repositories                                                | GitHub                    |

`bun test` runs `unit/` and `e2e/`. CI runs `browser/` in four Playwright shards.

Inside `unit/` and `browser/`, a test lives in the folder of the feature whose behavior it asserts. The folders use the same names as `src/`, such as `unit/prs/inbox/` or `browser/reviews/`. Shared code sits beside them:

- `support/`: helpers for `bun test`, such as `testServices`, `MemoryStorage`, `apiClient` and the preload `setup.ts`
- `fakes/`: `FakeGitHub` and `FakeWorkingCopyProvider`, stateful stand-ins for GitHub and for jj or Git working copies
- `fixtures/`: diffs and sources that unit tests and specs both read
- `browser/support/`: the Playwright fixture that starts a real server, and request helpers
- `browser/fixtures/`: Playwright helpers, such as `activity`, and the modules the component specs mount

## unit

Most behavior belongs here, because it is fast and exact. Call procedures with `createCaller` from `src/server/trpc/router.ts`, and domain functions directly. Use `apiClient` only to cover the HTTP layer itself: routing, host and origin checks, validation messages.

Inside a Bun test, call `const { caller, github, storage } = testContext()` from `support/testServices.ts`. Each call gives you a typed procedure caller, an empty `FakeGitHub`, an in-memory SQLite database and the daemon's `services`. Bun calls `stopServices` after the test, even if an assertion fails.

If you need your own database, GitHub client, viewer or managed working copies, use `testServices(storage, github)` directly. Call `stopServices(services)` yourself. It gives background work up to ten seconds to finish before closing the database.

Use `FakeGitHub` from `fakes/FakeGitHub.ts` for GitHub. It holds PRs, commits, diffs, files, comments, reviews, threads and review requests as state. Its writes change that state, so a test asserts what GitHub ends up holding, not which `gh` arguments ran. Use `github.open("example/project/12", { head, patch, changedFiles: 1 })` for a one-file PR or `github.add(summary, activity, options)` for a custom summary and activity.

Opening a PR diff starts background reconciliation. Set `changedFiles` to the number of files in the patch. If the count is missing or differs, Biff treats the diff as incomplete and skips classification for every hunk. Only files with changes that might belong to a multiline import need source text for classification. Supply those files by path in `files[base]` and `files[head]`.

Only `unit/github/` drives `GhClient` and `GhCommand` through a scripted `gh` command, to check the real client's arguments and parsing.

`reviewIdFor(storage, alias)` in `support/reviewIds.ts` stands in for a procedure's review lookup, such as `reviewIdFor(storage, "example/project/12")`.

## browser

Specs drive the real UI against a real Biff server. Only GitHub (`FakeGitHub`) and working copies (`FakeWorkingCopyProvider`) are fake.

- Import `test` and `expect` from `browser/support/server.ts`. Each Playwright worker starts `support/browserServer.ts` on its own free port; it serves the app that Playwright's global setup builds. Before each test the server drops its database and fakes, so a test starts from nothing.
- The `biff` fixture has two clients. `biff.api` calls the same procedures the browser calls, to arrange state and to check what the server saved. `biff.fakes` calls the test-only router in `support/testRouter.ts`, which only the browser-test server mounts.
- Hold or fail a request at the browser with `holdRequests` and `failRequests` from `browser/support/requests.ts`. A held request still reaches the real server when released, so the test can check what it saved. This is how specs check optimistic UI: the change shows before the save answers, a failure rolls back, and Retry works.
- `holdResponses` lets the server answer, then holds or loses that answer on its way to the browser. Use it for "the server saved, but the browser hasn't heard yet".
- Use `page.clock` for browser timing. The server's clock is real.

**Each test arranges exactly the data it needs.** This rule is strict:

- The test router only creates, reads, updates or deletes one kind of thing, such as a PR, a push, a review comment, a reply, a check, a working copy or a hunk approval.
- It has no scenario or seed procedures, such as `seedReviewWithThreeThreads`.
- Each test makes its own calls in its own `// Given` section.
- Small builders with obvious defaults for one entity are fine, such as a one-line file change or a PR with a title and a head. Shared fixtures that encode several use cases, and chains of fixtures that many specs depend on, are not.

Two specs mount one piece of the UI without the app or its API: `browser/resources/resources.spec.ts` and `browser/folds/fold-renderer.spec.ts`. They form the `components` project in `playwright.config.ts`, and Vite serves them on port 5173. Every other spec is in the `server` project.

## e2e

These start a Biff server in-process with `Bun.serve`, so they run under `bun test`; Playwright's runner uses Node. They exist because they use real jj repositories, which the browser suite replaces with `FakeWorkingCopyProvider`. Keep them few: they cover local reviews and agent sessions end to end, such as comments surviving a daemon restart and an agent session's live stream reconnecting.
