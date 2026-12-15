import { useEffect, useState, type RefObject } from "react";
import type { FileDiffLoadedFiles, FileDiffMetadata } from "@pierre/diffs";
import { errorMessage } from "../../shared/errors";
import { lineLocation } from "../navigation/navigation";
import { useStableCallback } from "../ui/reactHooks";
import { loadDiffEditor, type DiffEdit } from "./DiffSurface";
import { diffContainer, rowLineIndex } from "./diffViewport";
import { canEditDiff, canLoadDiffSource, editableDiff } from "./fullSourceDiff";
import { holdLine, readCaretAnchor } from "./lineAnchor";
import type { ReviewFile } from "./patches";

interface EditingOptions {
  file: ReviewFile;
  activeDiff: RefObject<FileDiffMetadata>;
  viewport: RefObject<HTMLElement | null>;
  fetchSource(file: FileDiffMetadata): Promise<FileDiffLoadedFiles>;
  begin?: (path: string, original: string) => Promise<(contents: string) => void>;
  liveDiff?: boolean;
  placeCursor(line: number): void;
}

interface EditRequest {
  file: ReviewFile;
  session?: ReturnType<typeof createSession>;
  error?: string;
}

/**
 * Reserve the keyboard as soon as the reader asks to edit, before Pierre or the file loads.
 *
 * Only the request that is still open can attach an editor. Finishing an agent review cancels
 * a pending request, but a reader who already started typing can still save to the working copy.
 */
export function useDiffEditing(options: EditingOptions): {
  start(): Promise<void>;
  finish(discard?: boolean): void;
  loading: boolean;
  session?: DiffEdit;
  error?: string;
} {
  const { file, viewport, begin } = options;
  const [request, setRequest] = useState<EditRequest>();
  const current = request?.file === file ? request : undefined;
  const session = current?.session;
  const loading = Boolean(current && !session && !current.error);
  const live = useStableCallback(() => Boolean(options.begin && options.liveDiff));

  // Pierre completes the previous file's session when its rows unmount.
  if (request && (!current || (!begin && !session))) setRequest(undefined);

  useEffect(() => {
    if (!loading && !session) return;
    window.addEventListener("keydown", finishOnKey, true);
    return () => window.removeEventListener("keydown", finishOnKey, true);

    /** Leave Escape to the editor's find field and to panels outside the diff. */
    function finishOnKey(event: KeyboardEvent) {
      const path = event.composedPath();
      if (
        event.isComposing ||
        path[0] instanceof HTMLInputElement ||
        !path.includes(viewport.current!)
      )
        return;
      const mod = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
      const save = mod && event.key.toLowerCase() === "s";
      if (loading && event.key === " ") event.preventDefault();
      if (!save && event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (loading && save) return;
      if (!save && session?.changed() && !window.confirm(`Discard your edits to ${file.name}?`))
        return;
      finish(!save);
    }
  }, [loading, session]);

  /**
   * Resolve the focused row against the rendered diff because hydration changes row indexes.
   *
   * A deleted line has no new-side coordinate, so Pierre starts on the first visible line.
   */
  async function start() {
    if (!begin || loading || session || !canEditDiff(file)) return;
    const pending = { file };
    setRequest(pending);
    const root = diffContainer(viewport.current)?.shadowRoot;
    const row = root?.querySelector<HTMLElement>("[data-biff-focused]");
    const rendered = options.activeDiff.current;
    const location =
      row && rendered.name === file.name ? lineLocation(rendered, rowLineIndex(row)) : undefined;
    viewport.current?.focus({ preventScroll: true });

    try {
      const [source] = await Promise.all([
        canLoadDiffSource(file) ? options.fetchSource(file) : undefined,
        loadDiffEditor(),
      ]);
      const diff = editableDiff(file.original, source);
      if (diff.isPartial) throw new Error("The full file is unavailable.");
      const save = await begin(file.name, diff.additionLines.join(""));
      const line = location?.side === "RIGHT" ? location.line : undefined;
      const ready = createSession(line, save, live);
      setRequest((active) => (active === pending ? { file, session: ready } : active));
    } catch (cause) {
      setRequest((active) => (active === pending ? { file, error: errorMessage(cause) } : active));
    }
  }

  /** End at the caret without scrolling back to the line where editing began. */
  function finish(discard = false) {
    if (session) {
      const caret = readCaretAnchor(diffContainer(viewport.current)?.shadowRoot);
      session.finish(discard, caret);
      if (caret?.side === "additions") options.placeCursor(caret.line);
    }
    setRequest(undefined);
    viewport.current?.focus({ preventScroll: true });
  }

  return { start, finish, loading, session, error: current?.error };
}

/**
 * Keep the save and discard decision with the editor that produced the text.
 *
 * Pierre calls onComplete after React removes the editor, including when navigation ends an edit.
 * Navigation saves by default. Only a live diff can display the saved text in place.
 */
function createSession(
  line: number | undefined,
  save: (contents: string) => void,
  live: () => boolean,
) {
  let discard = false;
  let caret: ReturnType<typeof readCaretAnchor>;
  let changed: () => boolean = () => false;
  return {
    line,
    onAttach(check: () => boolean) {
      changed = check;
    },
    changed: () => changed(),
    finish(cancel: boolean, position: typeof caret) {
      discard = cancel;
      caret = position;
    },
    onComplete(path: string, original: string, contents: string) {
      if (discard || contents === original) return false;
      save(contents);
      // Saving from @- or a finished review changes @, not the snapshot on screen.
      if (!live()) return false;
      if (caret?.side === "additions") holdLine(path, caret.line, caret.offset);
      return true;
    },
  };
}
