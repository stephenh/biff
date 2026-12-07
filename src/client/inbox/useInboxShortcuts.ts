import { useLayoutEffect, type RefObject } from "react";
import type { InboxAction, InboxPR } from "../../shared/inbox/inbox";
import { matchesShortcut, registerShortcuts } from "../app/shortcuts";
import { authorShortcuts, inboxShortcuts } from "../app/shortcutDefinitions";

/**
 * Move through inbox rows with j and k, triage the focused row with s and a, and switch authors with h and l.
 *
 * Shortcuts stay quiet while a dialog, popover, or row menu is open. The focused row comes from the
 * page focus, or from `focus` when focus is in the toolbar, so a filter detour does not lose the row.
 */
export function useInboxShortcuts(options: {
  list: RefObject<HTMLElement | null>;
  rows: InboxPR[];
  focus: RefObject<{ id: string; index: number }>;
  /** Needs Review's author tabs after All, which h and l move between; My PRs has none. */
  authors?: string[];
  author: string;
  onAuthor(login: string): void;
  onTriage(pr: InboxPR, action: InboxAction): void;
}) {
  const list = options.list;
  const rows = options.rows;
  const shortcuts = [...inboxShortcuts, ...(options.authors ? authorShortcuts : [])];

  // A layout effect, like the one that focuses a row: a passive effect would leave the previous
  // render's handler installed after the row has focus, and its stale row list ignores a quick A or S.
  useLayoutEffect(() => {
    /**
     * Handle an inbox shortcut: h and l change the author tab, and the others act on the selected
     * row.
     */
    function onKeyDown(event: KeyboardEvent) {
      const key = event.key === "S" || event.key === "A" ? event.key.toLowerCase() : event.key;
      if (event.defaultPrevented || event.isComposing || !matchesShortcut(event, shortcuts)) return;
      if (
        document.querySelector(
          'dialog[open], [role="dialog"]:not([popover]), [popover]:popover-open, details[open]',
        )
      )
        return;
      if (event.key === "h" || event.key === "l") {
        if (!options.authors) return;
        event.preventDefault();
        const tabs = ["all", ...options.authors];
        const next =
          tabs[
            Math.max(
              0,
              Math.min(
                tabs.length - 1,
                tabs.indexOf(options.author) + (event.key === "h" ? -1 : 1),
              ),
            )
          ]!;
        options.onAuthor(next);
        return;
      }
      const links = Array.from(
        list.current?.querySelectorAll<HTMLAnchorElement>(".card-title") ?? [],
      );
      if (!links.length) return;
      const focused = links.findIndex((link) =>
        link.closest(".pr-card")?.contains(document.activeElement),
      );
      // Toolbar focus does not erase the last selected PR.
      const index =
        focused >= 0 ? focused : rows.findIndex((pr) => pr.id === options.focus.current.id);
      const pr = rows[index];
      if (["s", "a"].includes(key)) {
        if (pr) {
          event.preventDefault();
          if (event.repeat) return;
          if (key === "s")
            options.onTriage(pr, {
              action: pr.personal.snoozeUntil > Date.now() ? "unsnooze" : "snooze",
            });
          else
            options.onTriage(pr, {
              action: pr.personal.archived || pr.autoArchivedAt ? "restore" : "archive",
            });
        }
        return;
      }
      const next =
        index < 0
          ? 0
          : Math.max(0, Math.min(links.length - 1, index + (event.key === "j" ? 1 : -1)));
      event.preventDefault();
      links[next]!.focus({ preventScroll: true });
      // The title can be visible while the row's status and actions are still below the viewport.
      links[next]!.closest(".pr-card")?.scrollIntoView({ block: "nearest" });
    }
    // Handle row navigation before native link actions; g sequences belong to the shell.
    return registerShortcuts(
      [
        ...shortcuts,
        { keys: "Enter", description: "Open focused PR" },
        { keys: "⇧Enter", description: "Open focused PR in a new tab" },
      ],
      onKeyDown,
      true,
    );
  });
}
