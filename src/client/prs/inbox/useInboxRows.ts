import { useEffect, useLayoutEffect, useRef, type FocusEvent, type RefObject } from "react";
import type { InboxPR } from "../../../shared/prs/inbox/inbox";

/**
 * Keep the inbox's row order steady while the reader works through it, and keep a row focused.
 *
 * A background refresh can re-sort rows, for example when a PR gets a new commit. While focus is in
 * the list or a dialog opened from it, rows keep their previous positions so `j` and `k` do not jump.
 * A different `orderKey`, such as a new search, sorts again. A different `focusKey`, such as another
 * status tab, starts focus over at the first row. Rows mark themselves with `data-pr-id` and hold
 * their title link in `.card-title`.
 */
export function useInboxRows(
  sorted: InboxPR[],
  options: {
    list: RefObject<HTMLElement | null>;
    orderKey: string;
    focusKey: string;
    /** A dialog opened from a row holds the list's focus while it is open. */
    holding: boolean;
  },
) {
  const list = options.list;
  const focus = useRef({ id: "", index: 0 });
  const order = useRef<{ key: string; ids: string[] }>({ key: "", ids: [] });
  const holdingFocus = options.holding || list.current?.contains(document.activeElement);
  const rows = [...sorted];
  if (order.current.key === options.orderKey && holdingFocus) {
    const positions = new Map(order.current.ids.map((id, index) => [id, index]));
    rows.sort((a, b) => (positions.get(a.id) ?? Infinity) - (positions.get(b.id) ?? Infinity));
  }

  useLayoutEffect(() => {
    order.current = { key: options.orderKey, ids: rows.map((row) => row.id) };
    const retained = rows.findIndex((row) => row.id === focus.current.id);
    if (retained >= 0) focus.current.index = retained;
    // Never steal focus from a filter or menu while an asynchronous refresh completes.
    if (document.activeElement !== document.body && document.activeElement !== null) return;
    const links = list.current?.querySelectorAll<HTMLAnchorElement>(".card-title");
    const next = links?.[Math.min(focus.current.index, links.length - 1)];
    next?.focus({ preventScroll: true });
  });
  useEffect(() => {
    focus.current = { id: "", index: 0 };
  }, [options.focusKey]);

  /** Remember the focused row, so a refresh or a toolbar detour returns to it. */
  function rememberFocus(event: FocusEvent) {
    const card = (event.target as HTMLElement).closest<HTMLElement>("[data-pr-id]");
    const index = rows.findIndex((row) => row.id === card?.dataset.prId);
    if (index >= 0) focus.current = { id: rows[index]!.id, index };
  }

  return { rows, focus, rememberFocus };
}
