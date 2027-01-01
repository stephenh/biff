import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import type { InboxList, InboxPR, InboxTab } from "../../../shared/prs/inbox/inbox";
import type { PrUserAction } from "../../../shared/prs/prUserState";
import { useInbox } from "./useInbox";
import { UnreadThreadBadge } from "../../reviews/UnreadThreadBadge";
import { InboxDiscussion } from "./InboxDiscussion";
import { activityKeys } from "../../resources/activityKeys";
import { inboxFilters, showsArchived, visibleInboxRows } from "./visibleInboxRows";
import { age, InboxRow } from "./InboxRow";
import { OpenPullRequestForm } from "./OpenPullRequestForm";
import { useDocumentTitle } from "../../ui/reactHooks";
import { inboxLink, useInboxSelection } from "./useInboxSelection";
import { useInboxShortcuts } from "./useInboxShortcuts";
import { useInboxTriage } from "./useInboxTriage";
import { useInboxRows } from "./useInboxRows";
import { backgroundWrite } from "../../resources/backgroundWrite";
import { trpc } from "../../resources/trpc";

/**
 * Present a persistent personal inbox without acknowledging activity just by listing it.
 *
 * Keep the visible order stable during keyboard navigation, even as background refreshes update badges.
 */
export function PullRequests() {
  const [location] = useLocation();
  return <InboxView key={location} />;
}

/**
 * The inbox page for the current tab, My PRs or Needs Review, with that tab's own filter and
 * search.
 */
function InboxView() {
  const [location, navigate] = useLocation();
  const tab = location === "/needs-review" ? "requested" : "authored";
  const title = tab === "authored" ? "My PRs" : "Needs Review";
  const selection = useInboxSelection(tab);
  const mode = selection.mode;
  const resource = useInbox(tab, mode);
  const { repository, saveRepository } = useInboxRepository(tab, resource.data);
  const triage = useInboxTriage(resource);
  const [discussion, setDiscussion] = useState<{
    pr: InboxPR;
    view: "overview" | "comments";
    unreadOnly: boolean;
  }>();
  const list = useRef<HTMLDivElement>(null);
  const shown = visibleInboxRows(
    resource.data?.prs ?? [],
    {
      tab,
      mode,
      repository,
      search: selection.search,
      requestedAuthor: selection.requestedAuthor,
    },
    Date.now(),
  );
  const author = shown.author;
  const { rows, focus, rememberFocus } = useInboxRows(shown.rows, {
    list,
    orderKey: `${tab}:${mode}:${repository}:${selection.search}:${author}`,
    focusKey: `${tab}:${mode}:${author}`,
    holding: Boolean(discussion),
  });
  useDocumentTitle(title);

  useEffect(() => {
    /** Dismiss row menus with the same outside-click and Escape behavior as other menus. */
    function closeMenus(event: Event) {
      const escape = event instanceof KeyboardEvent && event.key === "Escape";
      if (event instanceof KeyboardEvent && !escape) return;
      list.current?.querySelectorAll<HTMLDetailsElement>("details[open]").forEach((menu) => {
        if (!escape && event.target instanceof Node && menu.contains(event.target)) return;
        menu.open = false;
        if (escape) menu.querySelector("summary")?.focus();
      });
    }
    window.addEventListener("pointerdown", closeMenus);
    window.addEventListener("keydown", closeMenus);
    return () => {
      window.removeEventListener("pointerdown", closeMenus);
      window.removeEventListener("keydown", closeMenus);
    };
  }, []);

  /** Close the row's menu and keep focus on its row, which may move or disappear after the change. */
  function act(pr: InboxPR, action: PrUserAction) {
    list.current?.querySelectorAll("details[open]").forEach((menu) => menu.removeAttribute("open"));
    list.current
      ?.querySelector<HTMLAnchorElement>(`[data-pr-id="${pr.id}"] .card-title`)
      ?.focus({ preventScroll: true });
    triage.act(pr, action);
  }

  useInboxShortcuts({
    list,
    rows,
    focus,
    authors: tab === "requested" ? shown.authors.map((entry) => entry.login) : undefined,
    author,
    onAuthor: (login) => navigate(inboxLink(location, mode, login)),
    onTriage: act,
  });

  return (
    <main className="dashboard">
      <div className="page-heading">
        <h1>{title}</h1>
        <p className="muted inbox-sync">
          {resource.data?.updatedAt ? `Updated ${age(resource.data.updatedAt)}` : ""}
        </p>
      </div>
      <div className="dashboard-tools">
        <input
          aria-label="Filter PRs"
          placeholder="Filter by author, repository, title, or number"
          value={selection.search}
          onChange={(event) => selection.setSearch(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key !== "Enter" ||
              event.shiftKey ||
              event.ctrlKey ||
              event.metaKey ||
              event.altKey ||
              event.nativeEvent.isComposing
            )
              return;
            event.preventDefault();
            const first = list.current?.querySelector<HTMLAnchorElement>(".card-title");
            first?.focus({ preventScroll: true });
            first?.closest(".pr-card")?.scrollIntoView({ block: "nearest" });
          }}
        />
      </div>
      <div className="inbox-filters">
        <nav className="tabs" aria-label="Inbox filters">
          {inboxFilters.map((entry) => (
            <Link
              key={entry}
              className={mode === entry ? "active" : ""}
              href={inboxLink(location, entry, author)}
            >
              {entry[0].toUpperCase() + entry.slice(1)}
              {shown.counts[entry] !== undefined && (
                <>
                  {" "}
                  <span className="inbox-count">{shown.counts[entry]}</span>
                </>
              )}
            </Link>
          ))}
        </nav>
        <select
          aria-label="Repository filter"
          value={repository}
          onChange={(event) => void saveRepository(event.target.value)}
        >
          <option value="">All repositories</option>
          {shown.repositories.map((repo) => (
            <option key={repo}>{repo}</option>
          ))}
        </select>
      </div>
      {tab === "requested" && (
        <nav className="tabs author-tabs" aria-label="Review authors">
          <Link
            className={author === "all" ? "active" : ""}
            href={inboxLink(location, mode, "all")}
          >
            All
          </Link>
          {shown.authors.map((entry) => (
            <Link
              key={entry.login}
              className={author === entry.login ? "active" : ""}
              href={inboxLink(location, mode, entry.login)}
              title="Number of PRs, youngest to oldest PR age"
            >
              {entry.login} ({authorStats(entry.prs)}){" "}
              <UnreadThreadBadge count={entry.prs.reduce((sum, pr) => sum + pr.unreadThreads, 0)} />
            </Link>
          ))}
        </nav>
      )}
      {triage.undo && (
        <div key={triage.undo.shownAt} className="inbox-notice" role="status">
          {triage.undo.label}{" "}
          <button
            title="Restore the previous inbox state; this does not re-request a GitHub review"
            onClick={() => void triage.undoAction()}
          >
            Undo
          </button>
          <button aria-label="Dismiss notification" onClick={triage.dismissUndo}>
            ×
          </button>
        </div>
      )}
      <div
        className="pr-list"
        ref={list}
        onFocusCapture={rememberFocus}
        onKeyDown={(event) => {
          if (
            event.key !== "Enter" ||
            !event.shiftKey ||
            event.ctrlKey ||
            event.metaKey ||
            event.altKey ||
            event.nativeEvent.isComposing
          )
            return;
          const link =
            event.target instanceof Element
              ? event.target.closest<HTMLAnchorElement>("a.card-title")
              : null;
          if (!link) return;
          event.preventDefault();
          if (!event.repeat) {
            // Leave the key event before opening: Chromium otherwise carries Shift into the new-window policy.
            const tab = document.createElement("a");
            tab.href = link.href;
            tab.target = "_blank";
            tab.rel = "noopener noreferrer";
            window.setTimeout(() => tab.click(), 0);
          }
        }}
      >
        {rows.map((pr) => (
          <InboxRow
            key={pr.id}
            pr={pr}
            onAct={(action) => act(pr, action)}
            onDiscussion={(view, unreadOnly) => setDiscussion({ pr, view, unreadOnly })}
          />
        ))}
      </div>
      {resource.data && rows.length === 0 && (
        <p className="empty-state">
          {resource.data.refreshing && !resource.data.updatedAt
            ? "Loading your PRs…"
            : "No PRs in this view."}
        </p>
      )}
      {/* The other filters don't load archived PRs, so a search there can't find or count them. */}
      {selection.search.trim() && !showsArchived(mode) && (
        <p>
          <Link href={inboxLink(location, "all", author)}>Search all PRs, including archived</Link>
        </p>
      )}
      {resource.data?.truncated && (
        <p className="muted">
          GitHub searches return at most 100 PRs. Previously tracked reviews are retained
          separately.
        </p>
      )}
      <OpenPullRequestForm />
      {discussion && (
        <InboxDiscussion
          key={discussion.pr.id}
          item={shown.prs.find((pr) => pr.id === discussion.pr.id) ?? discussion.pr}
          onMarkReviewed={(head) => triage.markReviewed(discussion.pr, head)}
          view={discussion.view}
          unreadOnly={discussion.unreadOnly}
          onClose={() => {
            setDiscussion(undefined);
            void resource.reload();
          }}
        />
      )}
    </main>
  );
}

/** Older snapshots use activity dates until GitHub supplies creation dates on refresh. */
function authorStats(items: InboxPR[]): string {
  if (!items.length) return "0";
  const dates = items.map((pr) => Date.parse(pr.createdAt ?? pr.updatedAt));
  return `${items.length} ${age(Math.max(...dates))
    .replace(" ago", "")
    .replace("just now", "0m")} - ${age(Math.min(...dates))
    .replace(" ago", "")
    .replace("just now", "0m")}`;
}

/**
 * Filter a list by repository, starting from the choice the server saved for it.
 *
 * The saved choice applies once per list, when its first snapshot arrives, so a later refresh does
 * not undo the reader's newer choice.
 */
function useInboxRepository(tab: InboxTab, list: InboxList | undefined) {
  const [repository, setRepository] = useState("");
  const preferencesTab = useRef("");

  useEffect(() => {
    if (!list || preferencesTab.current === tab) return;
    preferencesTab.current = tab;
    setRepository(list.preferences?.repository ?? "");
  }, [list, tab]);

  /** Apply the repository filter at once, and save it in the background. */
  function saveRepository(nextRepository: string) {
    preferencesTab.current = tab;
    const previous = repository;
    setRepository(nextRepository);
    backgroundWrite({
      activityKey: activityKeys.inboxPreferences(tab),
      label: "Save inbox repository filter",
      send: async () => {
        await trpc.inbox.savePreferences.mutate({ tab, repository: nextRepository });
      },
      failed: () => setRepository(previous),
    });
  }

  return { repository, saveRepository };
}
