# Database schema

- Give new tables a synthetic primary key. Keep domain identities in unique constraints and reference the synthetic key from new foreign keys.
- Give each application table one store in `src/server/stores/`. Use the singular table name in lower camel case plus `Store.ts`, e.g. `review_threads` becomes `reviewThreadStore.ts`. `test/unit/architecture.test.ts` derives the expected files from the migrated schema. Fix violations at the source; keep the test free of exemptions.
- Keep SQL in stores and `src/server/database/`. Only a table's store writes it outside migrations. Put a query in the store for its primary result, even when it joins other tables. Stores map rows and may import only `src/shared/`, `src/server/database/` and other stores. Feature modules open transactions and coordinate writes.
- Keep the GitHub client independent of persistence. `src/server/github/` may import only its own modules, `src/shared/` and types from `daemon/commands`. Use `import type` for the command runner.
- Name each function a `*Store.ts` module exports for the SQL it runs. `query…` only reads. `insert…` only inserts, and `insert…IfMissing` finds or inserts. `update…`, `upsert…` and `delete…` each do one kind of write. `store…` does more than one kind, and its JSDoc lists the writes. A store exports only SQL: a pure helper belongs in the module that owns its concept, and a use case belongs in its feature module. `test/unit/architecture.test.ts` checks the prefixes.
- Name integer timestamp columns with their unit, such as `started_at_ms` for epoch milliseconds. A bare `_at` is ambiguous: older integer columns such as `updated_at` hold milliseconds, while text columns such as `reviewed_at` hold ISO strings.
- A migration that rewrites a large table processes it in batches, such as 100 IDs per pass, rather than loading it whole with `.all()`. Migration 53 loaded 1 GB of snapshot JSON at once and ran past the deploy's health check.

# Files and modules

- Keep pure types and logic in `src/shared/`, independent of `src/client/` and `src/server/`. The client's only server import is `import type { AppRouter }` from `server/trpc/router`. Get `ReviewRef` from `src/shared/reviews/reviews.ts`.
- Group rules by feature. Use `reviews/` for Biff reviews and pending drafts. Use `prs/` for GitHub PRs and submitted reviews, and `prs/inbox/` for inbox lists. Use `workingCopies/` for checkouts and `agentSessions/` for sessions and snapshots. Mirror those paths in shared code, client data access and tests.
- Use the table's noun in lower camel case for an entity module. I.e. `review_threads` gives `reviewThreadStore.ts`, `ReviewThreadRow`, `reviews/reviewThreads.ts` and `test/unit/reviews/reviewThreads.test.ts`. Keep singular names singular (`pr_user_state` → `prUserState.ts`). Use `pr` in paths and `Pr` inside compound names. Keep reader-facing names such as `ReviewProgress`.
- Create an entity module only when it owns a rule. Name a standalone workflow across entities for the operation, such as `reviews/reviewMerge.ts`. Keep transactions and store calls in feature modules. A feature's `*Router.ts` validates requests and calls those modules. `src/server/trpc/router.ts` composes the procedures. `test/unit/architecture.test.ts` checks the import and transaction boundaries.
- Name a file after the concept it holds, not after one function in it.
- Put a small helper next to its only caller, or in the module that owns its concept. Don't create a file for one small function, hook, or constant.
- A new file is right for a real concept: a component with its own state or markup, a cohesive hook, or a domain module with several related functions.
- Don't create a catch-all `utils.ts`.

# Optimistic UX and background saves

- Apply a user's change immediately and send its mutation without waiting. Navigation, focus, scrolling, and unrelated actions never wait for a save.
- For data a `useResource` owns, use its `mutate(label, update, send)`: it shows `update` now, sends, shows the server's answer, and on failure reloads the server's data. Other writes use `backgroundWrite({ id?, activityKey, label, send, failed? })`. Give each a useful label, such as the file and line.
- On failure, show the error in Activity with Retry, which sends the same write again. Reload the server's state rather than tracking what the last acknowledged value was. Keep drafts and selection.
- Don't queue, coalesce, or order writes in the browser. If two in-flight writes race, the next reload shows what the server saved.
- For appends such as publishing a comment, send a stable submission ID and deduplicate on the server, so Retry cannot post twice. Keep the composer text until the server acknowledges it.
- Never claim an action is published or durable before the server acknowledges it. Confirm destructive or non-idempotent operations.
- Test that the UI changes before the request completes, that a failure rolls back and Retry works, and that the next action isn't blocked. Prefer state-based checks of what the server ends up saving.
- A composer that must stay open until its save succeeds, such as editing a comment, keeps its text and sends through `backgroundWrite`; its `send` closes the composer after the server answers.

# Dialog headers and keyboard help

- Use `ModalHeader` for dialogs, dialog-style popovers, and dismissible review panels. Supply the title, an accessible close label, the existing close callback (or popover target), and context-specific shortcut definitions.
- `ModalHeader` provides the shared X and collapsed `?` disclosure. `ShortcutHelp` owns question-mark handling for the active scope and leaves text inputs alone. Do not add another help toggle or window listener for it.
- Keep native dialog/popover focus and dismissal behavior with the owner. Mark non-dialog panels with `data-modal-scope`. Embedded comment views share the outer header; `ModalBusyContext` lets their pending save disable its X.
- Keep reply drafts and background save feedback intact when closing. Hide unavailable shortcuts and retain existing close restrictions during foreground saves.

# Tests

- `test/unit/` (`bun test`) covers procedures and domain code over real SQLite and repositories; `test/browser/` (Playwright) covers the UI against a real Biff server with fake GitHub and working copies; `test/e2e/` (`bun test`) covers the UI against a real server. See [test/README.md](test/README.md) for which to use.
- Put a test in the feature folder for the behavior it asserts, such as `test/unit/prs/inbox/` or `test/browser/reviews/`. Helpers go in `test/support/`, GitHub stand-ins in `test/fakes/`, and shared diffs in `test/fixtures/`.
- In a browser spec, each test arranges exactly the data it needs in its own `// Given`, through the real API and the test router's create/read/update/delete procedures. No scenario or seed procedures, and no shared fixtures that encode several use cases.

# Formatting and lint

- Run `bun run fmt` (oxfmt) and `bun run lint` (oxlint, warnings fail) before pushing; CI checks both.

# Running Biff during development

On sh13, the live Biff instance is the **systemd user service `biff.service`**. It runs a release built from a commit, not this working copy: building or editing here never changes the live app.

To deploy, run `biff-deploy`, installed from [`deploy/biff-deploy`](deploy/biff-deploy):

```sh
biff-deploy            # build origin/main and make it live
biff-deploy <revision> # deploy another commit deliberately
```

It builds the commit in `~/.local/share/biff/releases/<sha>`, backs up the database when migrations change, switches `~/.local/share/biff/current`, restarts the service, and rolls back if the health check fails, unless the new release already migrated the database past what the previous release knows.

- Deploy only what the user asked for, normally merged `main`. Run relevant tests first.
- Use `biff-deploy` or `systemctl --user restart biff.service`, not `bun start`, manual daemon kills, or a second CLI-started daemon. Isolated test/dev servers must not compete for the live port or database.
- Frontend changes require a browser-tab refresh after a deploy; the production app does not hot-reload. Tell the user when a refresh is needed.
- The browser URL remains `https://biff.draconian.app`. Routine app updates do not require a Caddy restart.
- Preserve the loopback-only listener at `127.0.0.1:4567`, the configured `BIFF_PUBLIC_ORIGIN`, and existing SQLite data at `/home/stephen/.local/share/biff/inbox.sqlite`.
- Local CLI commands still reuse the service and print localhost browser URLs.
- Agents must never start a Biff daemon. Use `biff review …` for agent sessions. If the service is restarting, keep the review ID and retry when it returns. Avoid bare `biff`, `biff --dashboard`, and `biff --prs` during a restart: they can start a competing daemon.

See [deployment instructions](deploy/README.md) for service configuration, backups, Tailscale security requirements, and troubleshooting.
