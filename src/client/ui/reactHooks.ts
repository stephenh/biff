import { useCallback, useEffect, useInsertionEffect, useRef } from "react";

// Small React hooks that are not tied to one feature.

/** Keep renderer callbacks current before child layout effects without changing their identity. */
export function useStableCallback<Args extends unknown[], Result>(
  callback: (...args: Args) => Result,
): (...args: Args) => Result {
  const latest = useRef(callback);
  // Pierre renders in a child layout effect; a parent layout effect would update too late.
  useInsertionEffect(() => {
    latest.current = callback;
  });
  return useCallback((...args: Args) => latest.current(...args), []);
}

/** Name the page in the browser tab, and restore the previous name when it closes. */
export function useDocumentTitle(title: string) {
  useEffect(() => {
    const previous = document.title;
    document.title = `${title} — Biff`;
    return () => {
      document.title = previous;
    };
  }, [title]);
}
