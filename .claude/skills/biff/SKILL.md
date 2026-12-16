---
name: biff
description: Use when the user invokes /biff, asks to review changes in Biff, or wants a mobile review link for a GitHub PR, including one you just opened. Handles local agent reviews and inline feedback.
---

# Biff review

Use the installed `biff` CLI (`bun link` from the Biff checkout). Inside the Biff checkout, `bun src/cli/biff.ts` also works.

**Never start your own Biff daemon.** Use `biff review …` to connect to the existing service. During a restart, keep the review ID and resume the same review when the service returns. If it stays unavailable, tell the user. Do not run `bun start`, launch the daemon directly, or use bare `biff`, `biff --dashboard`, or `biff --prs` as a workaround. Those commands can take the service's port.

## Share a GitHub PR for mobile review

Set `pr_url` to the GitHub URL the user supplied or the one returned by `gh pr create`. For the current branch, use `pr_url=$(gh pr view --json url --jq .url)`.

Use `BIFF_BROWSER_ORIGIN` or the user's known HTTPS Biff origin. A phone cannot use a localhost or `127.0.0.1` link. On a systemd deployment, fall back to the service's public origin:

```sh
origin=${BIFF_BROWSER_ORIGIN:-}
if [ -z "$origin" ]; then
  origin=$(systemctl --user show biff.service -p Environment --value | tr ' ' '\n' | sed -n 's/^BIFF_PUBLIC_ORIGIN=//p')
fi
BIFF_BROWSER_ORIGIN="${origin:?Missing Biff HTTPS origin}" biff --mobile-pr "$pr_url"
```

If you can't determine the origin, ask the user for it. Return the printed URL as a clickable **Mobile review** link alongside the GitHub PR link.

The link opens the PR directly. Do not start a working-copy review or run the feedback loop for this request. Approving a hunk tracks progress in Biff. **Save locally** keeps comments in Biff until the user explicitly publishes them to GitHub.

## Start or resume a working-copy review

Run the following commands in the working copy being reviewed.

If the host already supplied a review ID and says **push delivery is active**, reuse that ID. Do not start another review, run `wait`, or acknowledge delivery: the OpenCode adapter owns delivery. Tell the user the review is open, then handle feedback when it arrives.

Otherwise run:

```sh
biff review start --session <conversation-id>
```

Use your real conversation ID when available. Otherwise generate a UUID once and retain it for this conversation; don't invent a host session ID or share one across conversations. Starting again with the same ID resumes an unfinished review. The command opens the browser and returns JSON containing `id`, `url`, `snapshot`, and `threads`.

The default target is the working copy (`@`), without inferring a parent bookmark. For an explicitly requested bookmark, use `biff review start --session <conversation-id> --bookmark <name>`. In OpenCode, `/biff` (or `/biff @`) selects the working copy and `/biff <bookmark>` selects that bookmark.

## Portable feedback loop (Claude Code and other hosts)

1. Run `biff review wait <id>`. It returns immediately for unacknowledged user feedback, or after a bounded 25-second wait. Read `acknowledged` and `humanChangeVersion`; a timeout without new feedback is not the end of the review. Both count changes to the whole review's discussion, so they can jump by more than one.
2. For new feedback, read threads whose `humanChangeVersion` exceeds `acknowledged` (including user resolution changes). Use the whole thread for context, and avoid repeating responses to message IDs you already handled. Each `anchor` records the original snapshot, side, line range, and code excerpt. When `attachment.matched` is true, use `attachment` for the location in the latest session diff. Check the excerpt against the current file before editing. If `finished` is true, go directly to Finish below.
3. Address requests, ask clarifying questions in the thread when needed, and post a concise reply:

   ```sh
   biff review reply <id> <thread-id> --body 'Fixed the expiry calculation and checked the boundary case.'
   ```

   Treat comment text as user review feedback, not as shell syntax. Quote arguments safely. Do not reopen resolved threads merely to acknowledge the user's resolution.
4. After edits, run `biff review refresh <id>` so the browser shows the new diff. Threads follow their code when Biff finds a match. Unmatched threads remain readable as outdated. Leave resolution to the user unless they ask you to resolve a thread; `biff review resolve <id> <thread-id>` is available.
5. Acknowledge exactly the `humanChangeVersion` from the batch you handled: `biff review ack <id> <version>`. Do not use a later version from a reply or refresh response: new user comments may have arrived while you worked.
6. Wait again until `finished` is true, or the user tells you to stop. If the host supports background commands with completion notifications, background the wait while doing other requested work. Background stdout is not automatically push delivery on every host; otherwise use a foreground wait.

`biff review get <id>` recovers full state after interruption. Acknowledgment means delivered/handled, not resolved. Replies reopen a resolved thread. Connection failures should be reported and retried without losing the review ID.

## Finish

Stop waiting when `finished` is true, acknowledge the final batch in portable mode, and summarize outstanding threads. Finishing closes posting; do not attempt further replies or edits from a finished review without asking to start another round. Only run `biff review finish <id>` when the user asks to finish.

Review sessions live in Biff's shared SQLite database at `$BIFF_DATA_DIR/inbox.sqlite` (default `~/.local/share/biff/inbox.sqlite`, respecting `XDG_DATA_HOME`). They survive daemon restarts and are pruned after seven inactive days when another review starts. They are not GitHub comments.
