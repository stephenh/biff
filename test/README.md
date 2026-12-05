# Tests

Tests are grouped by what is real in them. Put a new test in the first directory that can prove the behavior.

| Directory  | Runner                              | What is real                                                                                              | What is faked                                |
| ---------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `unit/`    | `bun test` (`bun run test:unit`)    | Server procedures and domain code, SQLite, jj and Git repositories, `src/client/` and `src/shared/` logic | GitHub (`gh` is stubbed per test)            |
| `browser/` | Playwright (`bun run test:browser`) | The UI in Chromium, served by Vite                                                                        | The whole API: `browser/fixtures/fakeApi.ts` |
| `e2e/`     | `bun test` (`bun run test:e2e`)     | The UI in Chromium, a Biff server, SQLite, jj repositories                                                | GitHub                                       |

`bun test` runs `unit/` and `e2e/`. CI runs `browser/` in four Playwright shards.

## unit

Most behavior belongs here, because it is fast and exact. Call procedures with `createCaller` from `src/server/trpc/router.ts`, and domain functions directly. Use `apiClient` only to cover the HTTP layer itself: routing, host and origin checks, validation messages.

Build services with `testServices(storage, gh)` from `unit/testServices.ts`. It wires every service the way `src/server/daemon/index.ts` does, with `gh` answered by your fake instead of GitHub; `offlineGitHub` fails any call. Close with `stopServices(services)` so background work finishes before the database closes. Opening a PR starts background reconciliation, as in production, so a `gh` fake must answer what reconciliation reads: the PR's `changed_files` and file contents.

`reviewIdFor(storage, alias)` in `unit/reviewIds.ts` stands in for a procedure's review lookup, such as `reviewIdFor(storage, "example/project/12")`.

## browser

Specs drive the real UI against a typed, stateful fake of the API.

- `fakeApi(page, overrides, state)` answers every tRPC call. `defaultApi()` must have an answer for every procedure, so adding one to the router fails `tsc` until the fake handles it.
- The fake keeps state like a fresh server: approvals, follow-ups, read receipts, the local discussion, and the review draft live in a `FakeState`. Pass your own `fakeState()` to seed or inspect it.
- A spec overrides only the procedures it is about. Prefer that to adding stateful behavior in the spec; move behavior that several specs need into `fakeApi.ts`.

Vite proxies `/api` to a closed port, so a call the fake does not answer fails visibly, instead of reaching a live Biff or GitHub.

## e2e

These start a Biff server in-process with `Bun.serve`, so they run under `bun test`; Playwright's runner uses Node. Keep them few: they cover what only a real server shows, such as an agent session's live stream reconnecting.
