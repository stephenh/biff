import { useState, type KeyboardEvent, type RefObject } from "react";
import type { FileDiffLoadedFiles, FileDiffMetadata } from "@pierre/diffs";
import { errorMessage } from "../../shared/errors";
import { lineLocation } from "../navigation/navigation";
import { useStableCallback } from "../ui/reactHooks";
import { loadDiffEditor, type DiffEdit } from "./DiffSurface";
import { diffContainer, rowLineIndex } from "./diffViewport";
import { canEditDiff, canLoadDiffSource, editableDiff } from "./fullSourceDiff";
import { readCaretAnchor, type EditAnchor } from "./lineAnchor";
import type { ReviewFile } from "./patches";

export interface DiffEditingProps {
  /** Check the new side against disk and return a save bound to that exact version. */
  beginFileEdit?: (path: string, original: string) => Promise<(contents: string) => void>;
  /** Only live reviews show the edit in place and restore the review cursor to the edited line. */
  liveEditAnchor?: RefObject<EditAnchor | undefined>;
}

interface EditingOptions extends DiffEditingProps {
  file: ReviewFile;
  activeDiff: RefObject<FileDiffMetadata>;
  viewport: RefObject<HTMLElement | null>;
  fetchSource(file: FileDiffMetadata): Promise<FileDiffLoadedFiles>;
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
  onKeyDown(event: KeyboardEvent): void;
  loading: boolean;
  session?: DiffEdit;
  error?: string;
} {
  const { file, viewport, beginFileEdit } = options;
  const [request, setRequest] = useState<EditRequest>();
  const current = request?.file === file ? request : undefined;
  const session = current?.session;
  const loading = Boolean(current && !session && !current.error);
  const liveAnchor = useStableCallback(() => options.liveEditAnchor);

  // Pierre completes the previous file's session when its rows unmount.
  if (request && (!current || (!beginFileEdit && !session))) setRequest(undefined);

  /** Leave Escape to the editor's find field. While loading, Space would scroll the viewport. */
  function onKeyDown(event: KeyboardEvent) {
    if (!loading && !session) return;
    const native = event.nativeEvent;
    if (native.isComposing || native.composedPath()[0] instanceof HTMLInputElement) return;
    if (loading && event.key === " ") event.preventDefault();

    const mod = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
    const save = mod && event.key.toLowerCase() === "s";
    if (!save && event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    if (loading && save) return;
    if (!save && session?.changed() && !window.confirm(`Discard your edits to ${file.name}?`))
      return;
    finish(!save);
  }

  /**
   * Open the editor at the focused line.
   *
   * A deleted line has no new-side coordinate, so Pierre starts on the first visible line.
   */
  async function start() {
    if (!beginFileEdit || loading || session || !canEditDiff(file)) return;
    const pending = { file };
    setRequest(pending);
    const root = diffContainer(viewport.current)?.shadowRoot;
    const row = root?.querySelector<HTMLElement>("[data-biff-focused]");
    // Loading unchanged lines can change row indexes, so use the diff currently on screen.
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
      const save = await beginFileEdit(file.name, diff.additionLines.join(""));
      const line = location?.side === "RIGHT" ? location.line : undefined;
      const ready = createSession(diff, line, save, liveAnchor);
      // If the reader cancels and starts another edit of the same file, ignore the first result or error.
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

  return { start, finish, onKeyDown, loading, session, error: current?.error };
}

/**
 * Keep the save and discard decision with the editor that produced the text.
 *
 * Pierre calls onComplete after React removes the editor, including when navigation ends an edit.
 * Navigation saves by default. Only a live diff can display the saved text in place.
 */
function createSession(
  diff: FileDiffMetadata,
  line: number | undefined,
  save: (contents: string) => void,
  liveAnchor: () => DiffEditingProps["liveEditAnchor"],
) {
  let discard = false;
  let caret: ReturnType<typeof readCaretAnchor>;
  let changed: () => boolean = () => false;
  return {
    diff,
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
      const anchor = liveAnchor();
      if (!anchor) return false;
      anchor.current =
        caret?.side === "additions" ? { path, line: caret.line, offset: caret.offset } : undefined;
      return true;
    },
  };
}
