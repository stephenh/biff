import { useEffect, useState } from "react";
import type { InboxAction, InboxPR, PersonalState } from "../../shared/inbox/inbox";
import type { PullRequestRef } from "../../shared/reviews/reviews";
import { activityKeys } from "../resources/activityKeys";
import { backgroundWrite } from "../resources/backgroundWrite";
import type { useInbox } from "./useInbox";
import { trpc } from "../resources/trpc";

/**
 * Archive, snooze, and restore inbox PRs, and offer to undo the latest change for five seconds.
 *
 * Each command changes the displayed row now and saves in the background. The server answers a
 * triage command with the PR's personal state before it, which the Undo notice sets again.
 * `shownAt` tells notices for repeated commands apart.
 */
export function useInboxTriage(resource: ReturnType<typeof useInbox>) {
  const [undo, setUndo] = useState<{
    pr: InboxPR;
    shownAt: number;
    label: string;
    previous: PersonalState;
  }>();

  useEffect(() => {
    if (!undo) return;
    const timer = window.setTimeout(() => setUndo(undefined), 5_000);
    return () => window.clearTimeout(timer);
  }, [undo]);

  /** Apply the whole personal state immediately and save it in the background. */
  function act(pr: InboxPR, action: InboxAction) {
    const personal = { ...pr.personal };
    if (action.action === "archive") personal.archived = true;
    else if (action.action === "restore") {
      personal.archived = false;
      personal.restoredUntil = Date.now() + 7 * 86_400_000;
    } else if (action.action === "snooze") personal.snoozeUntil = Date.now() + 86_400_000;
    else if (action.action === "unsnooze") personal.snoozeUntil = 0;
    else return;
    updateItem(pr.id, (item) => ({ ...item, personal }));
    backgroundWrite({
      activityKey: activityKeys.inboxTriage(),
      label: `${actionLabel(action)} · ${pr.repository.nameWithOwner} #${pr.number}`,
      send: async () => {
        const result = await trpc.inbox.triage.mutate({
          pr: pullRequestRef(pr),
          change: { action: "set", personal },
        });
        setUndo({
          pr,
          shownAt: Date.now(),
          label: actionLabel(action),
          previous: result.previous,
        });
        void resource.reload();
      },
      failed: () => void resource.reload(),
    });
  }

  /** Restore the personal state from before this notification's action, whatever happened since. */
  function undoAction() {
    if (!undo) return;
    const { pr, previous } = undo;
    // After an archive, the list keeps the PR only while the reader views Archived or All. If the
    // list no longer has the PR, add back the copy from when the reader archived it.
    // `visibleInboxRows` sorts the rows, so the PR returns to its old place.
    resource.update((list) => {
      const current = list.prs.find((item) => item.id === pr.id) ?? pr;
      return {
        ...list,
        prs: [...list.prs.filter((item) => item.id !== pr.id), { ...current, personal: previous }],
      };
    });
    backgroundWrite({
      activityKey: activityKeys.inboxTriage(),
      label: `Undo ${undo.label}`,
      send: async () => {
        await trpc.inbox.triage.mutate({
          pr: pullRequestRef(pr),
          change: { action: "set", personal: previous },
        });
        void resource.reload();
      },
      failed: () => void resource.reload(),
    });
    setUndo(undefined);
  }

  /** Clear the new-changes pill now; the acknowledgment pins the version the reader saw. */
  function markReviewed(pr: InboxPR, head: string) {
    const version = pr.status?.newChangesVersion;
    if (!pr.status?.viewerNewChanges || version === undefined) return;
    updateItem(pr.id, (item) => ({
      ...item,
      status: item.status && { ...item.status, viewerNewChanges: false },
    }));
    backgroundWrite({
      activityKey: activityKeys.newChanges(),
      label: `Mark changes reviewed · ${pr.repository.nameWithOwner} #${pr.number}`,
      send: async () => {
        await trpc.inbox.acknowledgeChanges.mutate({ pr: pullRequestRef(pr), head, version });
        void resource.reload();
      },
      failed: () => void resource.reload(),
    });
  }

  /** Hide the Undo notice without undoing its action. */
  function dismissUndo() {
    setUndo(undefined);
  }

  /** Change one row of the displayed list before the server confirms it. */
  function updateItem(id: string, change: (item: InboxPR) => InboxPR) {
    resource.update((list) => ({
      ...list,
      prs: list.prs.map((item) => (item.id === id ? change(item) : item)),
    }));
  }

  return {
    act,
    undo,
    undoAction,
    dismissUndo,
    markReviewed,
  };
}

/** Describe the acknowledged personal action in the Undo notice. */
function actionLabel(action: InboxAction) {
  const labels: Record<string, string> = {
    archive: "PR archived",
    restore: "PR restored",
    snooze: "PR snoozed for 1 day",
    unsnooze: "PR unsnoozed",
  };
  return labels[action.action] || "PR updated";
}

/** The PR an inbox row shows, as procedures name it. */
function pullRequestRef(item: InboxPR): PullRequestRef {
  return { repo: item.repository.nameWithOwner, number: item.number };
}
