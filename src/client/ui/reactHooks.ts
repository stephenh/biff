import { useCallback, useEffect, useInsertionEffect, useRef, useSyncExternalStore } from "react";

// Small React hooks that are not tied to one feature.

/**
 * A function that never changes identity but always calls the latest `callback`, updated before
 * child layout effects run.
 */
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

const touchInput = "(pointer: coarse)";

/**
 * Whether touch is the main input, rather than a mouse or trackpad.
 *
 * Safari on an iPad always reports touch, even while a trackpad is attached.
 */
export function useTouchInput(): boolean {
  return useSyncExternalStore(subscribeToTouchInput, () => matchMedia(touchInput).matches);
}

/** Call `listener` when the main input changes, such as when a laptop switches to tablet mode. */
function subscribeToTouchInput(listener: () => void) {
  const query = matchMedia(touchInput);
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
}
