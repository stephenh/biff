import { useEffect, useState } from "react";
import { useSearch } from "wouter";
import type { InboxFilter, InboxTab } from "../../../shared/prs/inbox/inbox";
import { inboxFilters } from "./visibleInboxRows";
import { isJsonObject, readJson, writeJson } from "../../resources/browserStorage";

/**
 * Read a list's status filter and author tab from the URL, falling back to the last visit's.
 *
 * Each list remembers its filter, author, and search in browser storage. A URL with any query
 * parameter is an explicit selection, so missing parameters mean the defaults, not the
 * remembered values.
 */
export function useInboxSelection(tab: InboxTab) {
  const params = new URLSearchParams(useSearch());
  const [remembered] = useState(() => readInboxSelection(tab));
  const requestedAuthor =
    tab === "requested" ? (params.get("author") ?? (params.size ? "" : remembered.author)) : "";
  const selectedMode = params.get("filter") ?? (params.size ? "todo" : remembered.mode);
  const mode = inboxFilters.includes(selectedMode as InboxFilter)
    ? (selectedMode as InboxFilter)
    : "todo";
  const [search, setSearch] = useState(remembered.search);

  useEffect(() => {
    // Storage may be blocked; the current selection still works in this tab.
    writeJson(`biff:inbox-selection:${tab}`, { mode, author: requestedAuthor, search });
  }, [tab, mode, requestedAuthor, search]);

  return { mode, requestedAuthor, search, setSearch };
}

/** The inbox URL for a filter and an author, such as `/prs?filter=todo&author=alice`. */
export function inboxLink(path: string, mode: InboxFilter, author: string): string {
  const params = new URLSearchParams();
  // An explicit Todo selection must override a remembered filter on the next visit.
  params.set("filter", mode);
  if (author) params.set("author", author);
  return `${path}${params.size ? `?${params}` : ""}`;
}

/**
 * The tab's saved filter, author and search, or the defaults when localStorage has none or an
 * invalid one.
 */
function readInboxSelection(tab: string): { mode: InboxFilter; author: string; search: string } {
  // Each field falls back on its own, so an invalid filter keeps a valid author.
  const value = readJson(`biff:inbox-selection:${tab}`, isJsonObject);
  return {
    mode: inboxFilters.find((filter) => filter === value?.mode) ?? "todo",
    author: typeof value?.author === "string" ? value.author : "",
    search: typeof value?.search === "string" ? value.search : "",
  };
}
