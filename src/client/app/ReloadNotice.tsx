import { useEffect, useState } from "react";

/**
 * Ask the reader to reload when the browser can't fetch one of Biff's own scripts.
 *
 * This usually happens when someone deploys Biff while the tab is open. The new release can rename
 * a script before the tab fetches it. I.e. a tab left on the inbox fetches the syntax highlighter
 * only when the reader opens a PR. Without that script, the diff stays on "Preparing diff…".
 */
export function ReloadNotice() {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    /** Vite sends this event to `window` whenever a dynamic `import()` fails. */
    function onPreloadError() {
      setFailed(true);
    }
    window.addEventListener("vite:preloadError", onPreloadError);
    return () => window.removeEventListener("vite:preloadError", onPreloadError);
  }, []);

  // Let the reader choose when to reload. A reload discards some unsaved text, such as an edit to a
  // posted comment.
  return failed ? (
    <div className="reload-notice" role="alert">
      <span>
        Part of Biff could not load. Biff may have been updated since you opened this tab.
      </span>
      <button type="button" className="primary" onClick={() => window.location.reload()}>
        Reload
      </button>
    </div>
  ) : null;
}
