# Biff — big diff

A browser-based diff viewer focused on:

1. "big text" -- I'm old & need bigger fonts,
2. hunk-level incremental progress tracking -- game changer for coming back into PRs
3. PR dashboard that doesn't suck -- todo, archive, snooze, new changes, unread replies

[Here's a demo video.](https://www.youtube.com/watch?v=HV-A_erOV1o)

[![Watch the Biff demo](https://img.youtube.com/vi/HV-A_erOV1o/hqdefault.jpg)](https://www.youtube.com/watch?v=HV-A_erOV1o)

## Features

Screenshots include [joist-orm/joist-orm#2039](https://github.com/joist-orm/joist-orm/pull/2039).

### 1. Novel Unified Diff View

I've always preferred split diffs, because you see "the new code" as one coherent chunk.

But side-by-side leaves new code only a fraction of space, and I need bigger fonts, so biff uses unified style _but_ auto-coallpsed deleted lines by default:

[![A unified diff of EntityManager.ts with collapsed deleted lines and highlighted inline changes](docs/screenshots/readable-diffs.png)](docs/screenshots/readable-diffs.png)

This gives the best of both worlds--see only new code, deleted code at a glance, and use your fullscreen real estate.

### 2. Per-Hunk Progress Tracking

GitHub only tracks "have you viewed _this entire file_", but in PRs with either agents or humans I'm popping in & out all the time and only care about _unreviewed hunks_.

Biff tracks every hunk as reviewed/not-reviewed, mark hunks reviewed with `space`, `n` moves to "next unreviewed hunk":

[![Reviewed code dimmed above an unreviewed hunk in OneToManyCollection.ts, with per-file and PR hunk progress counters](docs/screenshots/review-progress.png)](docs/screenshots/review-progress.png)

Biff still sets GitHub's file Viewed checkbox, derived from "have you reviewed all hunks". It never reads it back, so marks you make on github.com don't change Biff's progress.

### 3. Logical Hunk Identities

Since we track per-hunk progress, it would be problematic if code above/below a hunk changing made you re-review the hunk (i.e. because it was nudged up/down a few lines in the file)

To avoid this, hunk identity is `file path + hash(diff contents)`, ignoring leading spaces/tabs on each changed line and excluding line numbers. Hunks can move or be re-indented without losing review progress or flags. Identical edits in the same file use line coordinates to distinguish their occurrences.

### 4. Breaking up Large Hunks

A new file or a large addition can show up as one giant hunk, but really I want to read it incrementally, and only have to re-review smaller chunks of it that change while iterating.

Biff splits additions and deletions at blank lines. When you replace text, Biff splits the added paragraphs and keeps all removed lines with the first one. For example, replacing five lines with three paragraphs gives you three hunks.

In JavaScript and TypeScript (including JSX and TSX), Biff treats a line containing only `*` inside JSDoc just like a blank line. Each paragraph gets its own review stop, even if it's only one line.

Biff starts a new review stop after a multiline JSDoc unless code follows `*/` on the same line. A one-line JSDoc stays with its declaration.

Within blocks of **25 or more nonblank lines**, Biff also looks for breaks before multiline JSDoc, standalone `//` comments, and multiline `return (` statements. Biff leaves at least five lines between these inferred breaks and at each end of the block. Paragraph breaks inside JSDoc don't count toward that limit.

Each split hunk then has its own progress:

[![A new EntityManager.visibility.test.ts file split into smaller hunks at blank lines, with 36 hunks tracked independently](docs/screenshots/large-hunks.png)](docs/screenshots/large-hunks.png)

### 5. Inline Diff of Diffs

When iterating on either a local change with an agent, or a GitHub PR with a human/agent, it's common to ask for changes, and then when re-reviewing the hunk have to wonder "what part of the diff is actually new/changed since my last review?"

Biff recognizes this scenario and automatically shows what changed **since you approved the hunk** (or even just read it), basically an inline "diff of diff". Deleted text is shown with strikethrough, and new text is a brighter green.

For example, [joist-orm/joist-orm#2180](https://github.com/joist-orm/joist-orm/pull/2180) added `indexName`, and a review request on the original review was to change the return type from `string | undefined` to just `string`, which the author did, and Biff shows this was the only change from the 1st review to 2nd review:

[![Biff strikes out “| undefined” in the return type and highlights the change from “return undefined” to “return name” inside the new indexName function](docs/screenshots/diff-of-diffs.png)](docs/screenshots/diff-of-diffs.png)

Biff uses several heuristics to get sane/pleasant diffs, i.e.:

- Keeps word replacements together (~~Repaint~~**Update** instead of a char-by-char like "remove `Re`, add `U`, keep `p`, etc.),
- Shows truly small fixes as char-by-char diffs (i.e. foo**d** for `foo` to `food`),
- Recognizes individual words within identifiers being renamed (i.e. get~~User~~**Account** for `getUser` to `getAccount`), and
- Compares prose word-by-word so that rewrapping a sentence doesn't mark every line as changed.

### 6. Actually Useful PR Inbox

I've used multiple PR inboxes over the years, GitHub, Graphite, Linear, but didn't find any of them "actually useful", primarily because I could never achieve "inbox zero" against the long-tail of PRs I was never going to get to.

Biff has a PR inbox that you can actively triage, hit `s` to snooze a PR for a day, `a` to archive it & remove yourself as a reviewer (it will be resurrected if the reviewer adds you back in GitHub).

There are also flags for unread comments/replies, so you can stop scanning the giant list of GitHub notifications in Slack wondering wtf you missed.

[![The Needs Review inbox with triage tabs, author filters, unread reply badges, and PR review and CI status](docs/screenshots/pr-inbox.png)](docs/screenshots/pr-inbox.png)

### 7. Local Reviews with Agents

Besides GitHub PRs, Biff can show diffs of Jujutsu or Git working copies on your local machine, as a `jj diff` / `git diff` replacement, while iterating on pre-PR, WIP work with your agent harness.

Biff's incremental progress tracking works especially well here, for "I've reviewed 90% of the agent's output and asked for a small change ... now what do I _really_ need to re-review?"

For quick fixes in a local review, Biff also supports inline editing, directly in the diff view: press `e`, then `Ctrl/Cmd+S` to save or `Escape` to discard. Edits go to the working copy, i.e. in Jujutsu they'll written to `@` even when you're reviewing `@-`.

In OpenCode, run `/biff` to review your agent’s local changes. The plugin links to the full desktop diff and forwards your review comments to the same OpenCode session. Other hosts can use the `/biff` skill to poll for comments.

#### Reviewing on a phone or tablet

`/biff` also gives you a mobile link to the same review. Both links use your [private Biff deployment's public origin](deploy/README.md#cli-and-browser-urls) when configured, or localhost otherwise. Set `BIFF_BROWSER_ORIGIN` in the OpenCode service's environment to override the destination. Open `/mobile` to resume recent agent reviews and see unread replies.

To hide the browser controls, open a Biff page and choose **Add to Home Screen**. In Chrome on Android, choose **Install**. In Safari on iPad, enable **Open as Web App** if prompted. The page you add decides what the icon opens. If you add `/mobile` or a page under it, the icon opens your agent reviews. If you add any other page, such as `/prs`, the icon opens My PRs in the desktop view. The app has no browser toolbar, so tap **↻** at the top to reload it. Android may also open links to Biff in the app. This depends on your link settings and where you tap the link. On iPad, links from other apps generally open in the browser.

For a GitHub PR, ask your agent to run `biff --mobile-pr https://github.com/OWNER/REPO/pull/NUMBER` and send you the link. On a host without a Biff daemon, set `BIFF_BROWSER_ORIGIN` so the link works on your phone. It opens `/mobile/pr/OWNER/REPO/NUMBER` directly, without a checkout or agent session. Approvals track progress in Biff. **Save locally** adds a Biff comment; it does not post to GitHub.

The mobile reader stacks the current file’s hunks vertically. Tap a hunk heading to select it, a line to comment, or the filename to choose a file. **Open full diff** switches to the desktop view with the same progress and discussion.

- **‹ / ›** move one hunk at a time, including reviewed hunks.
- **« / »** jump to the previous or next unreviewed hunk, wrapping across files without approving anything.
- **Approve** marks the selected hunk reviewed and advances to the next unreviewed hunk. On a reviewed hunk, **Undo** removes its approval.

On a touch screen, the desktop view has its own bottom bar. **« / »**, **Approve** and **Undo** work as above, and **c** opens a comment on the selected line. Tapping a line only selects it. By default, Biff collapses deleted lines when added lines replace them. **d** shows or hides the collapsed lines near the selected line. The **…** at the right end lists the keyboard shortcuts, and tapping one does the same as typing it. This menu leaves out `d` and `Space`, which have their own buttons, and shortcuts that need a held key or a click on the code. To change files, tap the filename. The bar also holds the file controls, such as **Find** and **File comments**. When the bar is too narrow, they move into a second **…** menu at the left end.

You can keep typing while the agent edits. Open drafts and saved comments follow their code when the diff refreshes. If Biff can't find a unique match for your draft, click **Choose new line**, select a line, and press `c` to continue.

With Jujutsu, Biff carries your local approvals into the PR review when the bookmark you reviewed points to the PR head. You can also review before creating a bookmark. If `jj commit` left an empty `@` above your unbookmarked work, you can review `@` and then publish `@-`. If several local reviews match the same PR, Biff keeps them separate.

[![An example inline conversation between a reviewer and a coding agent on Joist's TableOrderBy type](docs/screenshots/agent-feedback.png)](docs/screenshots/agent-feedback.png)

#### Ask AI on a GitHub PR

While reviewing other author's GitHub PRs, Biff can also give you your own, private-to-you AI conversations/comment threads to ask questions about the PR.

You start these agent threads by selecting a line, hit `c` to comment as normal, and use the **Ask AI** button. This will have Biff clone down a copy of the PR's repository (or reuse one if already existing), and boot-up a headless Claude Code session with your question.

When the agent replies, you'll see its response in the Biff comment thread, with all the unread/etc tracking as with other comment threads.

These **Ask AI** threads never go through GitHub, and are only visible to you.

This features requires the Biff host to have `gh` configured with repository access, and Claude Code signed in with a Claude subscription (`claude auth login`).

#### Send comments to the agent that opened a PR

When your OpenCode agent opens a PR, the `/biff` skill has it attach itself with `biff review start --pr https://github.com/OWNER/REPO/pull/NUMBER`. While an agent is attached, the PR's comment composer shows **Send to agent** instead of **Ask AI**.

Your comment goes straight into that OpenCode conversation. The agent pushes its fix to the PR and replies in the Biff thread. Your comment and its reply stay private in Biff.

**Ask AI** returns when the agent's session finishes, or after seven days without activity. Agents on other hosts can't receive comments this way, so their PRs keep **Ask AI**.

### 8. Vim-Style Shortcuts Everywhere

`j/k` for up/down in tables, `h/l` for left/right across files in the PR or tabs in a table, `space` to mark hunks as reviewed or comments as read, `n/p` for next/previous unreviewed hunk, `r` to reply to a comment, `R` to resolve it, `e` to edit your own, and many more.

Every page has a `?` icon which shows the keyboard shortcuts, which are vim/Linear inspired. On a touch screen, Biff hides this icon, but you can still press `?` on an attached keyboard. Without a keyboard, tap the **…** at the right end of a review’s bottom bar to list its shortcuts.

[![Review shortcuts with each key beside its description](docs/screenshots/keyboard-navigation.png)](docs/screenshots/keyboard-navigation.png)

### 9. Historical Hunks

Press `H` to see the historical hunks you've encountered in this file, grouped by overlapping line numbers:

[![The current diff beside historical hunks grouped by overlapping line numbers](docs/screenshots/historical-hunks.png)](docs/screenshots/historical-hunks.png)

This is especially useful when Biff can't confidently match the versions or show the entire edit inline (for example, a whole line of code disappeared). In that case you get the regular diff.

### 10. Frozen Pane

When viewing moved code, use `f` to open a split pane that freezes the current code, and then navigate to "where it moved to" to easily do a side-by-side _across different files & different locations_.

[![The current diff beside a frozen pane showing code from another file](docs/screenshots/frozen-pane.png)](docs/screenshots/frozen-pane.png)

### 11. Vim-Style Incremental Search

Hit `/` to search the current file, with matches highlighted as you type. Use `Enter` / `Shift+Enter` to move to the next/previous match, and `Escape` to clear the search and get back to reviewing.

[![Incremental search for visibl in EntityManager.visibility.test.ts, with highlighted matches and an 18-match count](docs/screenshots/incremental-search.png)](docs/screenshots/incremental-search.png)

Press `t` to list tests and suites in the current JavaScript, TypeScript, Python, Go, or Rust file. Type to filter by suite or test name, then press `Enter` to jump to the selected line, even outside the diff.

### 12. PR-Wide Full-File Search

Hit `Ctrl+F` / `Cmd+F` to search across all files in the PR, including unchanged code outside the diff. Results are grouped by file, so you can find a reference without opening every file or expanding all the hidden lines.

Use the arrow keys to preview matching lines, then `Enter` to jump into the code.

[![PR-wide search for em.ent showing five matching lines across three files, including a hidden line outside the diff](docs/screenshots/pr-wide-search.png)](docs/screenshots/pr-wide-search.png)

## Personal preferences

Edit [`src/shared/preferences.ts`](src/shared/preferences.ts) for auto-read comment authors, auto-reviewed file paths/names/suffixes, default reading settings, and diff appearance. Auto-reviewed paths match from the repository root; names and suffixes match in any directory. Saved browser settings take precedence over reading defaults.

Rebuild and restart Biff after changing this file, then refresh the browser tab.

## Install

> Disclaimer there are probably "works on my machine"-isms, i.e. my `draconian.app` domain name floating around.

Requires Bun and Git. Jujutsu (`jj`) is needed only for JJ workspaces; GitHub features require GitHub CLI (`gh`, authenticated with `gh auth login`).

```sh
bun install
bun run build
bun link
# Ensure ~/.bun/bin is on PATH.
cd ~/homebound/graphql-service
biff                 # register this working copy and open @
biff @-              # previous commit
biff --dashboard     # all registered working copies
biff --prs           # GitHub review queues
biff @ --no-open      # print a review URL without opening the browser
```

Interactive viewer commands start or reuse a local Bun daemon at **http://127.0.0.1:4567**. It serves the built React SPA and runs `jj`/`git`/`gh` directly. Credentials remain with `gh`.

Agent commands (`/biff` and `biff review …`) require a running daemon. They wait briefly through a restart and never start a second server. If you run Biff locally without a service manager, open Biff once before starting an agent review.

Git-only repositories and linked Git worktrees work without JJ installed. Colocated repositories continue to use JJ. In Git, `biff @` reviews staged, unstaged, and non-ignored untracked files against HEAD; `biff @-` reviews HEAD itself. You can also pass a Git ref or commit ID. The default branch review uses the merge base with `origin/HEAD`, `main`, or `master`; `biff review start --bookmark feature/name` selects a Git branch explicitly. Git working-tree reviews are live: file modification times and sizes, HEAD, and the index are checked before loading context or saving comments. If the file has changed, an agent session can still save a comment on lines in its captured patch. Other stale requests ask you to refresh. Biff does not create Git commits, objects, refs, or private indexes. A Git branch's review lasts until you start a new review or its linked PR closes.

- `BIFF_PORT` overrides port 4567.
- `BIFF_PUBLIC_ORIGIN=https://biff.draconian.app` opts the daemon into one additional HTTPS origin behind a reverse proxy. Agent links use that origin while the CLI connects over loopback. See [Caddy and systemd deployment](deploy/README.md) for the Tailscale-only setup, security requirements, and daemon handover commands.
- `BIFF_DATA_DIR` overrides the data directory (default: `$XDG_DATA_HOME/biff`, or `~/.local/share/biff`). All backend state uses one SQLite database, `inbox.sqlite`: working copies, reviews, progress, discussions, comment reads, publication receipts, agent sessions and delivery cursors, repository users, and the PR inbox. The CLI-started daemon writes logs to `daemon.log`.
- SQLite uses WAL mode and transactions. Nested review/session payloads remain JSON within individual database rows; registrations and review aliases have their own tables. Old JSON files are neither read nor imported. `BIFF_REVIEW_DIR` is no longer used. Re-register working copies with `biff` or the dashboard after switching from the JSON-backed version.
- `bun start` runs the daemon in the foreground. After updating Biff, rebuild and restart the daemon to pick up server changes.
