import { useEffect } from "react";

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
