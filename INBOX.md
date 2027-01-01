# PR inbox

The inbox has two tabs: **My PRs** for PRs I wrote, and **Needs Review** for PRs
that request my review. This document describes the rules a reader sees in them.
[ARCHITECTURE.md §5](ARCHITECTURE.md#5-github-data-flow) covers how Biff reads
GitHub and when it refreshes.

## TL;DR

Filters, in order: **Todo → Waiting → Shipped → Snoozed → Archived → All**.
Todo is the default. Status is primary; author is secondary.

### Todo

- On Needs Review: open PRs currently requesting my review or with new reviewable
  changes since my previous review, plus tracked PRs with my follow-ups or
  unread replies to threads I participated in.
- On My PRs: all my open PRs, plus completed PRs with follow-ups or unread feedback.
- Snooze and manual Archive hide a PR from Todo without clearing any messages,
  follow-up flags, or new-change attention. Newly detected reviewable changes
  unsnooze a previously reviewed open PR; manual Archive still wins.
- A PR counts once, even when several reasons apply.
- Reading a PR does not complete its outstanding review request or acknowledge new changes.
- Merged/closed PRs remain Todo only for follow-ups or unread discussion.
- Follow-ups and unread discussion have no filter of their own, because both
  already put a PR in Todo. The row's **N follow-ups** link and unread-thread
  badge show which PRs have them. Old Follow-ups and Unread links open Todo.

### Waiting

- Open reviewed PRs handed back to the author by my latest submitted Comment or
  Request changes review, with no outstanding review request or new reviewable changes.
- Waiting applies only on Needs Review. On My PRs, every open PR is already Todo.
- Approval does not enter Waiting. Standalone comments and replies do not enter it.
  An empty Comment review submitted on GitHub doesn't either, because GitHub also
  creates one for a standalone inline comment.
- New reviewable changes or a re-review request take the PR out of Waiting and
  return it to Todo, subject to the existing snooze/archive overrides. Unchanged
  rebases, import-only changes, and auto-reviewed changes do not.
- Approval, dismissal/deletion of the handoff review, or merge/closure also take it out of Waiting.
- Unread replies and follow-up flags can independently include a Waiting PR in
  Todo without ending the handoff. Reading replies does not end Waiting. The
  row's Waiting badge then names the cause, as in "Waiting on author · reviewed
  2d ago · 1 unread thread".
- Snooze and Archive hide Waiting without discarding the handoff. Restore or
  unsnooze can show it again if no intervening event ended the cycle.
- The row shows when I submitted the handoff review, not the PR's last update time.
- Waiting is worked out from the latest review each time, not remembered. So the
  PR waits again when the reason it stopped goes away: the re-review request is
  removed, I mark the new changes reviewed, or the PR is reopened. A stale review
  covering older pending work cannot establish Waiting over newer changes.

### Shipped

- Merged PRs that merged before I finished with them: GitHub still requested my
  review, or I had open follow-ups. Biff saves both when it sees the merge.
- Shipped applies only on Needs Review, like Waiting.
- Biff reads the request from its last poll before the merge, because GitHub may
  drop a request when a PR merges. A request and a merge that both land between
  two polls are missed.
- A PR I reviewed before it merged isn't Shipped, whatever its New changes flag
  says. A PR I archived isn't Shipped either, because Archive removed my request.
  Closed PRs that didn't merge are never Shipped.
- It lasts seven days from the merge, the same week after which an unapproved
  completed PR archives itself. Then the PR returns to whichever filters it
  qualifies for, such as Todo while follow-ups remain.
- Submitting a review after the merge takes the PR out of Shipped. GitHub allows
  only Comment reviews on a merged PR. As with New changes, an empty Comment review
  from GitHub doesn't count. Clearing follow-ups doesn't end Shipped, because it
  records what happened at the merge.
- My approval from before a re-request doesn't archive a Shipped PR immediately.
- Snooze and Archive hide Shipped. Restore within the week shows it again.
- The row says what I missed, as in "Shipped without your review · 2 open
  follow-ups · merged 2d ago", plus any unread threads, which also put it in Todo.

### Snoozed

- Non-archived PRs with an unexpired snooze.
- Snooze lasts one day. Newly detected reviewable changes after my previous review
  wake it, including another code change while the New changes flag is already set.
  Replies, review requests, unchanged rebases, and auto-reviewed changes do not wake it.
  (A review request does wake a PR that is also archived; see Archived.)
- Expiration returns the PR to whichever active filters it qualifies for.
- Completed PRs can still automatically archive while snoozed.

### Archived

- One destination for explicit manual archives and automatically completed work.
- Archive (`a`) can hide any PR, including one with unread messages, follow-ups,
  or new changes. When GitHub still requests my review, Archive first removes that
  request, without changing previous reviews or other reviewers' requests. If the
  removal fails, the PR stays unarchived.
- Replies and pushes do not wake manual archives. Explicit Restore, or a GitHub
  review request made after the archive, can restore an open PR. Biff compares
  GitHub's time for the request with the archive's time, which is GitHub's time
  for removing my request when Archive removed one. A review request also ends the
  snooze of the PR it restores.
- Automatic archival requires all of:
  - Merged or closed.
  - No relevant unread messages and no follow-ups.
  - My current approval, or at least seven days since merge/closure.
  - A successful refresh of the PR's conversation since GitHub last updated the PR.
- Another person's approval does not satisfy the approval condition.
- My approval permits immediate archival after completion, but never archives an
  open PR. Unread messages and follow-ups block it indefinitely.
- New follow-ups or replies can reverse automatic archival, never manual Archive.
- Restore to inbox grants seven days before automatic archival can run again.
  Restore does not invent outstanding work: a restored completed PR without
  replies/follow-ups is available in All, not Todo.
- Opening an archived PR does not restore it. Only explicit Restore does that.
- The browser loads archived PRs only while I view Archived or All, because the archive keeps
  growing. While I view another filter, Archived and All show no count. The repository menu then
  lists only the selected repository and repositories with unarchived PRs. When I search there,
  a link below the results repeats the search in All.

### All

- Literally all saved PRs belonging to this tab: open, merged, closed,
  read, unread, flagged, snoozed, and archived.
- Text/repository restrictions and the selected author still narrow the rows.
- This is saved history, not every PR on GitHub and not both tabs combined.
- Reading history never changes personal state or message receipts.

## Review work versus read state

For Needs Review, after excluding archived and snoozed PRs:

```text
Todo = (open AND myReviewCurrentlyRequested)
    OR (open AND newReviewableChanges)
    OR followUpCount > 0
    OR unreadThreads > 0
```

My PRs uses `open` instead of `open AND myReviewCurrentlyRequested`.
Todo is not just follow-ups and unread discussion: an outstanding review request
remains Todo even when every message is read.

- Review requested → I open it → still Todo.
- Review requested → I read the last reply → still Todo.
- Review requested → I snooze/archive → hidden despite the request.
- I submit Comment or Request changes and GitHub clears the request → no newer
  changes, replies, or follow-ups → leaves Todo, enters Waiting, remains in All.
- I approve and GitHub clears the request → no newer changes, replies, or follow-ups →
  leaves Todo without entering Waiting, remains in All.
- Request clears but a follow-up remains → stays Todo.
- Someone later replies in my thread → returns to Todo, unless manually archived
  or still snoozed.
- Last reply read and last follow-up cleared → leaves Todo if no request or new changes remain.
- Another review is requested → returns to Todo unless snoozed/archived.
- Reviewable code changes after my previous review → returns to Todo and unsnoozes,
  unless manually archived. This does not create a GitHub review request.

“Submit review” includes Comment, Approve, and Request changes. Individual inline
replies and general comments are not review submissions. Whether review work
remains depends on GitHub's current request state, not on whether a comment or
review exists. Only Approve satisfies the fast-archive condition.

There is no PR-level Mark read / Mark unread action or automatic `seen`
acknowledgment. Opening the diff, overview, comments, or a background browser tab
does not mark anything read. Thread-level Mark read acknowledges only the exact
displayed message IDs. Other threads and concurrent replies remain unread.

### Unread discussion

- Unread messages are a Todo attention reason, not a separate filter. Thread badges
  and the conversation's unread-only view show which messages are unread.
- Relevant unread messages are derived from per-message read receipts.
- On my PRs, all other people's discussion and review feedback with text counts.
- On others' PRs, replies in conversations I participated in count. General PR
  comments form one conversation; participating there includes its other comments.
- Bare approvals, my own messages, new commits, and new review requests are not
  unread messages. A new request already belongs in Todo as outstanding work.
- Only comments published on GitHub count. A Biff thread that hasn't been published
  is never unread.
- Comments by the authors in `autoReadCommentAuthors` (`src/shared/preferences.ts`),
  such as review bots, are marked read as Biff imports them.
- Merged/closed PRs with unread discussion remain in Todo. Snooze and Archive
  override visibility without clearing message receipts.

## New reviewable changes

New changes is a durable flag, separate from GitHub's review request, my approval,
unread messages, follow-ups, and hunk approvals. It applies after any completed
review, not only an approval:

| Situation                                                       | Copy                                                 |
| --------------------------------------------------------------- | ---------------------------------------------------- |
| I approved, then reviewable code changed                        | **New changes · you previously approved**            |
| I requested changes, then reviewable code changed               | **New changes · you requested changes**              |
| I submitted a comment-only review, then reviewable code changed | **New changes since your review**                    |
| I have never submitted a review                                 | Ordinary review-request status; no New changes badge |

- Biff compares newly present reviewable hunks against the previous complete,
  classified PR comparison. A hunk Biff saw earlier, such as one from a
  local review, can still be newly present in the PR comparison.
- It uses hunk identities, semantic splitting, duplicate disambiguation,
  and exclusions for auto-reviewed files and import-only changes. A different SHA
  alone is not new work. Non-text review units count when they are reviewable.
- The first complete comparison establishes a quiet baseline. Older unapproved hunks
  are not new changes, even if the previous review was submitted without approving them.
- Only complete, current head/base comparisons create attention. Failed, stale,
  incomplete, local, or single-commit comparisons cannot create it.
- The approval indicator stays. New changes shows as a small text pill, not another
  icon. A re-review request after my approval takes precedence in the copy.
- The flag clears only after a successful Comment/Approve/Request changes review
  submission covering the current version, or explicit **Mark changes reviewed**
  in the PR overview. Biff sees reviews submitted on GitHub when it refreshes the conversation.
  Remote comment-only reviews need summary text: an empty COMMENTED review can
  also be GitHub's implicit receipt for a standalone inline comment, so Biff does
  not guess. Explicit Biff review submissions can have only inline comments.
- Opening any view, approving hunks, reading threads, posting standalone comments or
  replies, snoozing, and archiving do not acknowledge changes. Removing the changed
  code does not implicitly acknowledge the flag either.
- Acknowledgment is pinned to the displayed head and change version. A later push
  or base update reconciled during submission must remain pending. Replayed review
  receipts cannot clear work discovered after the original acknowledgment.
- Explicit acknowledgment changes Biff only; it does not submit a review, remove
  a GitHub request, or change message receipts. It saves optimistically in the
  background, and a failure stays in Activity with Retry.
- Closed/merged PRs do not acquire new-change work, and a retained flag does not
  put a completed PR in Todo or block automatic archival.

## Status and author hierarchy

- Only Needs Review has author tabs. Its status counts cover every human author,
  or only Dependabot while the Dependabot tab is selected. Selecting a human author
  never changes the counts. My PRs counts every PR. Text and repository filters
  affect the counts on both.
- Author tabs and their PR stats reflect the selected status.
- The selected author stays selected while it has matches; otherwise the first
  matching author is selected. Authors with no matches get no tab.
- Authors sort by oldest matching PR creation time, with Dependabot always last.
  Older snapshots fall back to update time when creation time is unavailable.
- The All-authors tab excludes Dependabot; its own author tab remains available.
  `h` / `l` move between All and the displayed authors.
- The All status is last. Unknown or absent status parameters default to Todo.

## Saved state and refresh

Archive, snooze, restore and message receipts are saved on the server, so they are
shared across browser tabs, browsers and restarts.

- GitHub's search returns at most 100 PRs per tab, and the list says so when it hits
  that limit. PRs Biff has seen stay in their tab after they leave the search
  results, so replies, follow-ups, and new reviewable changes can bring them back.
- Only Biff's server reads GitHub. It refreshes a tab in the background when the tab's
  saved list is at least two minutes old. Two things make the server check that:
  - **An open inbox.** The browser asks the server for the saved list every three
    seconds, and the server checks both tabs each time. So they refresh about every two
    minutes. A hidden browser tab doesn't ask.
  - **A timer in the server.** It checks every two minutes, even with no browser open. A
    list that the last check refreshed is still slightly under two minutes old at the
    next one. So with only the timer, the tabs refresh about every four minutes.
- Biff checks a finished PR less often as it ages: every thirty minutes at first,
  every hour a day after it closed, and every 14 hours after two weeks. So a reply on
  an old merged PR can take longer to appear. Biff also checks automatically archived
  PRs, so new replies can reactivate them.
- Ninety days after a PR closes, the inbox stops checking it. Biff then shows a new
  reply only after I open the PR.
- Biff doesn't check manually archived PRs that are missing from the search results.
  Retry in Activity while viewing Archived checks them too, within the same ninety
  days.
- The open inbox shows saved changes within three seconds, including read receipts,
  follow-up changes, and automatic archival or reactivation.
- A failed refresh keeps the saved rows and shows **Refresh failed** on the PR,
  with Retry in Activity. A PR whose refresh failed doesn't automatically archive:
  a failure is not evidence of no replies or follow-ups.

## Actions, background saves, and sorting

- `a` archives the focused PR, or restores it if it's already archived. `s` snoozes
  it, or unsnoozes it if it's already snoozed.
- Actions apply immediately and save in the background, one at a time for each PR.
  Other rows, navigation, and rapid reversals remain available.
- A failed save reloads the server's state, and the failure stays in Activity with Retry.
- A saved action shows Undo for five seconds. Undo sets the PR's personal state back
  to what it was before that action, even if another tab changed it since. Undoing
  an archive doesn't add my review request back on GitHub.
- Needs Review lists the oldest PRs first, by creation time. My PRs lists the newest
  first. PR identity breaks ties.
- Background refreshes preserve row order while the reader is navigating the
  unchanged list or has its discussion modal open.

## Follow-up lifecycle

Follow-ups are durable personal flags, independent of resolution and unread state.
Hunk flags use the hunk's identity: its path and changed text, ignoring indentation,
plus coordinates for duplicate edits. Complete current comparisons remove flags for
hunks that no longer exist. Failed requests, incomplete/single-commit diffs, and
custom local bases do not remove them. Deleted threads lose flags. A Biff thread
keeps its flag when it's published to GitHub. New work remains flagged until
explicitly cleared or its underlying hunk/thread genuinely disappears.

## Implementation references

- [Types and filters](src/shared/prs/inbox/inbox.ts)
- [State, refresh, and archival](src/server/prs/inbox/inbox.ts)
- [GitHub discovery and current review requests](src/server/github/githubClient.ts)
- [Relevant discussion messages](src/shared/reviews/commentActivity.ts)
- [Inbox actions and author hierarchy](src/client/prs/inbox/PullRequests.tsx)
- [Rows, counts, and author tabs](src/client/prs/inbox/visibleInboxRows.ts)
- [Shared thread receipts](src/client/reviews/useReviewCommentReads.ts)
- [Follow-up persistence](src/server/reviews/followUps.ts)
- [New-change attention and acknowledgment](src/server/prs/prUserState.ts)
- [Classified PR comparison](src/server/reviews/reconciliation.ts)
