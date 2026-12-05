import { useEffect, useRef, useState } from "react";
import { Link, Redirect, useLocation, useSearch } from "wouter";
import type { InboxAction, InboxFilter, InboxPR } from "../shared/inbox";
import { useInbox } from "./useInbox";
import { UnreadThreadBadge } from "./UnreadThreadBadge";
import { InboxDiscussion } from "./InboxDiscussion";
import { ActivityScope } from "./ActivityStatus";
import { age } from "./age";
import { inboxFilters, inboxView } from "./inboxView";
import { InboxRow } from "./InboxRow";
import { OpenPullRequestForm } from "./OpenPullRequestForm";
import { useDocumentTitle } from "./useDocumentTitle";
import { inboxLink, useInboxSelection } from "./useInboxSelection";
import { useInboxRepository } from "./useInboxRepository";
import { useInboxShortcuts } from "./useInboxShortcuts";
import { inboxSaveScope, useInboxTriage } from "./useInboxTriage";
import { useInboxRows } from "./useInboxRows";

/**
 * Present a persistent personal inbox without acknowledging activity just by listing it.
 *
 * Keep the visible order stable during keyboard navigation, even as background refreshes update badges.
 */
export function PullRequests() {
  const [location] = useLocation();
  const params = new URLSearchParams(useSearch());
  // Older links chose Needs Review and Dependabot with a view parameter on /prs.
  const legacyView = location === "/prs" ? params.get("view") : null;
  if (legacyView === "requested" || legacyView === "dependabot") {
    const filter = params.get("filter") as InboxFilter;
    return (
      <Redirect
        to={inboxLink(
          "/needs-review",
          inboxFilters.includes(filter) ? filter : "todo",
          legacyView === "dependabot" ? "dependabot" : "",
        )}
      />
    );
  }
  return <InboxView key={location} />;
}

/** Keep each queue's browser preferences separate when switching between inbox routes. */
function InboxView() {
  const [location, navigate] = useLocation();
  const view = location === "/needs-review" ? "requested" : "authored";
  const title = view === "authored" ? "My PRs" : "Needs Review";
  const selection = useInboxSelection(view);
  const mode = selection.mode;
  const resource = useInbox(view, mode === "archived");
  const { repository, saveRepository } = useInboxRepository(view, resource.data);
  const triage = useInboxTriage(resource);
  const [discussion, setDiscussion] = useState<{
    pr: InboxPR;
    view: "overview" | "comments";
    unreadOnly: boolean;
  }>();
  const list = useRef<HTMLDivElement>(null);
  const shown = inboxView(
    resource.data?.items ?? [],
    {
      view,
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
    orderKey: `${view}:${mode}:${repository}:${selection.search}:${author}`,
    focusKey: `${view}:${mode}:${author}`,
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
  function act(pr: InboxPR, action: InboxAction) {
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
    authors: view === "requested" ? shown.authors.map((entry) => entry.login) : undefined,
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
              {entry[0].toUpperCase() + entry.slice(1)}{" "}
              <span className="inbox-count">{shown.counts[entry]}</span>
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
      {view === "requested" && (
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
              <UnreadThreadBadge
                count={entry.prs.reduce((sum, pr) => sum + (pr.unreadThreads ?? 0), 0)}
              />
            </Link>
          ))}
        </nav>
      )}
      <ActivityScope scope={inboxSaveScope} />
      {triage.undo && (
        <div key={triage.undo.token} className="inbox-notice" role="status">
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
          item={shown.items.find((pr) => pr.id === discussion.pr.id) ?? discussion.pr}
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
