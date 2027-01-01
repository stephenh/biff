import {
  inboxMatches,
  type InboxFilter,
  type InboxPR,
  type InboxTab,
} from "../../../shared/prs/inbox/inbox";

export const inboxFilters: InboxFilter[] = [
  "todo",
  "waiting",
  "shipped",
  "snoozed",
  "archived",
  "all",
];

/**
 * Whether a status filter shows archived PRs.
 *
 * The browser downloads archived PRs only for these filters. The archive keeps growing, so
 * including it in every download would make the inbox slower over time.
 */
export function showsArchived(mode: InboxFilter): boolean {
  return mode === "archived" || mode === "all";
}

/** What the reader chose to see in one inbox list. */
export interface InboxSelection {
  tab: InboxTab;
  mode: InboxFilter;
  repository: string;
  search: string;
  /** The author tab from the URL or browser storage; Needs Review falls back to its first author. */
  requestedAuthor: string;
}

/** An author tab in Needs Review, with the PRs that match the status filter. */
export interface InboxAuthor {
  login: string;
  prs: InboxPR[];
}

/**
 * Choose the PRs an inbox shows, their order, and the counts on its tabs.
 *
 * The repository filter and search narrow every tab. Needs Review then groups PRs by author: humans
 * whose oldest PR waits longest come first, and Dependabot comes last. An unknown requested author
 * falls back to the first tab. The All author tab shows every human's PRs, and the status counts
 * cover the same side of that human/Dependabot split as the selected tab. Needs Review lists older
 * PRs first, while My PRs lists the newest first.
 *
 * I.e. alice opened a PR three days ago and bob one a day ago, so the tabs are All, alice, bob,
 * dependabot; requesting "carol" selects alice.
 */
export function visibleInboxRows(listed: InboxPR[], selection: InboxSelection, now: number) {
  const { tab, mode, repository } = selection;

  // Restoring a PR shows it in the inbox for a week, even if GitHub still reports it archived.
  const prs = listed.map((pr) => ({
    ...pr,
    autoArchivedAt: pr.personal.restoredUntil > now ? undefined : pr.autoArchivedAt,
  }));
  const sorted = [...new Set(prs.map((pr) => pr.repository.nameWithOwner))].sort();
  // A saved repository with no PRs stays selectable, so the reader can see why the list is empty.
  const repositories = [...new Set([...sorted, ...(repository ? [repository] : [])])];
  const search = selection.search.trim().toLowerCase();
  const matching = prs.filter(
    (pr) =>
      (!repository || pr.repository.nameWithOwner === repository) &&
      `${pr.title} ${pr.repository.nameWithOwner} ${pr.number} ${pr.author.login}`
        .toLowerCase()
        .includes(search),
  );

  // Order authors by how long their oldest PR has waited, with Dependabot after every human.
  const byAuthor = new Map<string, InboxPR[]>();
  for (const pr of matching.filter((pr) => inboxMatches(pr, mode, now)))
    byAuthor.set(pr.author.login, [...(byAuthor.get(pr.author.login) ?? []), pr]);
  const oldest = new Map(
    [...byAuthor].map(([login, prs]) => [login, Math.min(...prs.map(openedAt))]),
  );
  const authors: InboxAuthor[] = [...byAuthor.keys()]
    .sort(
      (a, b) =>
        Number(isDependabot(a)) - Number(isDependabot(b)) ||
        oldest.get(a)! - oldest.get(b)! ||
        a.localeCompare(b),
    )
    .map((login) => ({ login, prs: byAuthor.get(login)! }));
  const requested = selection.requestedAuthor;
  // Only Needs Review has author tabs; other tabs use "" for no author filter.
  // In Needs Review, keep "all" or a requested author who has PRs here. Otherwise
  // fall back to the first author tab, or "" when no PR matches the status filter.
  const author =
    tab === "requested"
      ? requested === "all" || byAuthor.has(requested)
        ? requested
        : (authors[0]?.login ?? "")
      : "";

  // "" keeps every author, "all" keeps every human, and a login keeps that author.
  const rows = matching.filter(
    (pr) =>
      inboxMatches(pr, mode, now) &&
      (!author || (author === "all" ? !isDependabot(pr.author.login) : pr.author.login === author)),
  );
  rows.sort((a, b) => {
    // Review older work first, but keep the author's newest work on top; old snapshots may lack creation dates.
    const opened = openedAt(a) - openedAt(b);
    return (tab === "requested" ? opened : -opened) || a.id.localeCompare(b.id);
  });

  // Status counts span human authors, while the separate Dependabot tab counts bot work only.
  // `isDependabot` is false for "all" and "", so those count human PRs. I.e. on the
  // alice tab the counts cover every human; on the dependabot tab, only Dependabot.
  // Other tabs count every matching PR.
  const counted =
    tab === "requested"
      ? matching.filter((pr) => isDependabot(pr.author.login) === isDependabot(author))
      : matching;
  // While the selected filter hides archived PRs, the server leaves them out of `listed`. Archived
  // and All would then count too few PRs, so give them no count.
  const counts = Object.fromEntries(
    inboxFilters
      .filter((filter) => showsArchived(mode) || !showsArchived(filter))
      .map((filter) => [filter, counted.filter((pr) => inboxMatches(pr, filter, now)).length]),
  ) as Partial<Record<InboxFilter, number>>;

  return { prs, repositories, authors, author, rows, counts };
}

/** Older snapshots use activity dates until GitHub supplies creation dates on refresh. */
function openedAt(pr: InboxPR): number {
  return Date.parse(pr.createdAt ?? pr.updatedAt);
}

/** Whether a login is Dependabot's, as `dependabot` or `dependabot[bot]` in any case. */
function isDependabot(login: string): boolean {
  return /^dependabot(?:\[bot\])?$/i.test(login);
}
