import { useEffect, useRef, type JSX } from "react";
import { EditProvider, FileDiff, VirtualizerContext } from "@pierre/diffs/react";
import type { Editor, EditorOptions, EditorType } from "@pierre/diffs/edit";
import type {
  FileDiffLoadedFiles,
  FileDiffMetadata,
  FileDiffOptions,
  VirtualFileMetrics,
  Virtualizer,
} from "@pierre/diffs";
import { diffHighlightOptions } from "../../shared/preferences";
import { fullSourceDiff } from "./fullSourceDiff";
import type { ReviewFile } from "./patches";
import { useDiffTextSelection } from "./useDiffTextSelection";
import { useStableCallback } from "../ui/reactHooks";
import { useDiffSymbols } from "../symbols/useDiffSymbols";

interface DiffSurfaceProps {
  file: ReviewFile;
  contents?: FileDiffLoadedFiles;
  virtualizer: Virtualizer;
  metrics: VirtualFileMetrics;
  options: FileDiffOptions<undefined, undefined>;
  /** The Activity key of a failed copy, for a pane whose dialog header claims it. */
  copyActivityKey?: string;
  /** Present while the reader edits the new file's lines in the diff. */
  edit?: DiffEdit;
}

/** One edit session on the diff's new file. */
export interface DiffEdit {
  /** Reuse the prepared diff across renders. Pierre treats a fresh object without a cache key as a new diff. */
  diff: FileDiffMetadata;
  /** The new-file line that receives the caret; the first visible line when omitted. */
  line?: number;
  /**
   * Receive the new file's text from before and after the session, when it ends.
   *
   * Return true to keep showing the edited text until the saved diff replaces it.
   */
  onComplete(path: string, original: string, contents: string): boolean;
  /** Receive a check for whether the reader has changed the text, once the editor attaches. */
  onAttach?(changed: () => boolean): void;
}

/** Pierre's editor class, once `loadDiffEditor` has fetched it. */
let DiffEditor: typeof Editor | undefined;

/**
 * Fetch the editor's code on first use, so reading a diff does not load it.
 *
 * Resolve this before passing `edit` to `DiffSurface`.
 */
export async function loadDiffEditor() {
  DiffEditor ??= (await import("@pierre/diffs/edit")).Editor;
}

/**
 * Render the same prepared diff and token options in the main and frozen reading windows.
 *
 * `useDiffVirtualizer` attaches Pierre's virtualizer to the pane's scroll container.
 * `VirtualizerContext` tells `FileDiff` to use it. Pierre's `VirtualizedFileDiff` chooses
 * the rows to mount in `computeRenderRangeFromWindow`, including the overscan buffer.
 *
 * Decorate those rows in `onPostRender` below or in the pane's forwarded callback.
 * Query the shadow DOM on each pass: Pierre can replace rows without a React render.
 * See `syncApprovalEditsInDOM` for how the main viewer handles data arriving after a render.
 */
export function DiffSurface(props: DiffSurfaceProps): JSX.Element {
  const selection = useDiffTextSelection(props.copyActivityKey);
  const symbols = useDiffSymbols();
  // The new file's text when the session started, which decides whether there is anything to save.
  const original = useRef("");
  const host = useRef<HTMLElement>(undefined);
  const editor = useRef<Editor<"file-diff">>(undefined);
  // The session's callbacks outlive the render that ended it, so keep the last `edit`.
  const edit = useRef(props.edit);
  if (props.edit) edit.current = props.edit;
  const editing = Boolean(props.edit);

  const onRender = useStableCallback<
    Parameters<NonNullable<FileDiffOptions<undefined, undefined>["onPostRender"]>>,
    void
  >((node, instance, phase) => {
    host.current = phase === "unmount" ? undefined : node;
    selection.onRender(node, instance, phase);
    symbols(node, instance, phase);
    props.options.onPostRender?.(node, instance, phase);
  });

  useEffect(() => {
    if (!editing) return;
    window.addEventListener("beforeunload", warnBeforeUnload);
    return () => window.removeEventListener("beforeunload", warnBeforeUnload);

    /** A reload or tab close would discard text that has not been saved. */
    function warnBeforeUnload(event: BeforeUnloadEvent) {
      if (editor.current && editor.current.getText() !== original.current) event.preventDefault();
    }
  }, [editing]);

  useEffect(() => {
    const element = host.current;
    if (!editing || !element) return;
    element.addEventListener("click", selectWholeLine);
    return () => element.removeEventListener("click", selectWholeLine);

    /**
     * Extend a clicked line number's selection over its line break.
     *
     * The editor selects only the line's text, so Backspace would leave an empty line behind.
     * The last line has no line break after it.
     */
    function selectWholeLine(event: MouseEvent) {
      const origin = event.composedPath()[0];
      const selections = editor.current?.getViewState().selections;
      if (!(origin instanceof Element) || !origin.closest("[data-gutter]")) return;
      if (event.shiftKey || selections?.length !== 1) return;

      const selection = selections[0];
      const start = selection.start;
      const lines = editor.current!.getText().split("\n");
      const wholeText =
        start.line === selection.end.line &&
        start.character === 0 &&
        selection.end.character === lines[start.line]?.length;
      if (!wholeText || start.line >= lines.length - 1) return;

      editor.current!.setSelections([
        { start, end: { line: start.line + 1, character: 0 }, direction: "forward" },
      ]);
    }
  }, [editing]);

  return (
    <EditProvider createEditor={createEditor}>
      <VirtualizerContext.Provider value={props.virtualizer}>
        <FileDiff
          fileDiff={props.edit?.diff ?? fullSourceDiff(props.file.original, props.contents)}
          metrics={props.metrics}
          edit={editing}
          editorOptions={{ onAttach: startEditing }}
          onEditComplete={(event) =>
            event.newFile &&
            edit.current?.onComplete(event.newFile.name, original.current, event.newFile.contents)
              ? "accept"
              : "reject"
          }
          options={{
            ...diffHighlightOptions,
            themeType: "dark",
            diffStyle: "unified",
            diffIndicators: "bars",
            overflow: "wrap",
            disableFileHeader: true,
            hunkSeparators: "line-info",
            ...props.options,
            unsafeCSS: `${diffTextCSS}${props.options.unsafeCSS ?? ""}`,
            onPostRender: onRender,
          }}
        />
        {selection.status}
      </VirtualizerContext.Provider>
    </EditProvider>
  );

  /** Remember the text the session starts from, and put the caret after the line's indentation. */
  function startEditing(attached: Editor<"file-diff">) {
    editor.current = attached;
    original.current = attached.getText();
    edit.current?.onAttach?.(() => attached.getText() !== original.current);

    const line = edit.current?.line;
    if (!line) return attached.focus({ lineNumber: "first-visible" });
    const indentation = /^\s*/.exec(original.current.split("\n")[line - 1] ?? "")![0];
    attached.focus({ lineNumber: line, character: indentation.length });
  }
}

/** Build Pierre's editor for `EditProvider`; `loadDiffEditor` has fetched its class by then. */
function createEditor<Type extends EditorType>(
  type: Type,
  options: EditorOptions<Type, undefined, undefined>,
  key?: string,
) {
  return new DiffEditor!(type, options, key);
}

/**
 * Make the text around the code stand out less than the code.
 *
 * Draw line numbers smaller, which also gives the code more width, and dim the numbers of added and
 * deleted lines. Draw the labels of collapsed sections smaller, such as "12 unmodified lines".
 */
export const diffTextCSS = `
  /* Numbers below 11px are hard to read, so stop there, unless the code itself is smaller.
     The number keeps the code's line height. Align it to the top of the line to center it beside
     the code's first row. */
  [data-line-number-content] {
    font-size: min(1em, max(11px, 0.6em));
    vertical-align: top;
  }
  /* The renderer still draws the number beside the editor's caret in its own color. */
  :host {
    --diffs-fg-number-addition-override: color-mix(in lab, var(--diffs-addition-base) 75%, var(--diffs-bg));
    --diffs-fg-number-deletion-override: color-mix(in lab, var(--diffs-deletion-base) 75%, var(--diffs-bg));
  }
  /* The renderer puts an empty cell beside "No newline at end of file". Keep it from widening the
     column. */
  [data-gutter-buffer] { padding-inline: 0; }
  [data-gutter-buffer]::before { min-width: 0; }
  /* Match the text size of the comment previews in lineComments.css. The renderer also uses this
     attribute for the label of folded imports. The bar around the label keeps its fixed height. */
  [data-unmodified-lines] { font-size: 12px; }
`;

/**
 * Keep deleted lines as the 10px strip they have while reading, for a diff the reader edits.
 *
 * Pierre rejects folded ranges on editable rows, so the rows stay mounted and this hides them.
 * The first row of each deleted block draws the strip; without it, every block above the caret
 * would open and move the code when the reader starts or stops editing.
 */
export const collapsedDeletionCSS = `
  [data-line-type="change-deletion"] { display: none; }
  :not([data-line-type="change-deletion"]) + [data-line-type="change-deletion"],
  [data-line-type="change-deletion"]:first-child {
    display: block; height: 10px; min-height: 0; padding-block: 0; overflow: hidden;
    font-size: 0; line-height: 10px;
  }
  [data-line-type="change-deletion"] > [data-line-number-content] { display: none; }
  [data-content] > :not([data-line-type="change-deletion"]) + [data-line-type="change-deletion"]::before,
  [data-content] > [data-line-type="change-deletion"]:first-child::before {
    content: "− deleted"; padding: 0 1ch; font: 9px/10px system-ui, sans-serif; color: #efa5ad;
  }
`;

/**
 * Paint a hairline between adjacent hunks without changing row heights.
 *
 * Pierre's own change runs have context between them. Biff creates adjacent changes
 * when it splits one run into paragraphs. Source coordinates survive full-source hydration.
 */
export function semanticDividerCSS(file: FileDiffMetadata): string {
  const selectors: string[] = [];
  for (const section of file.hunks) {
    let oldLine = section.deletionStart;
    let newLine = section.additionStart;
    let previousWasChange = false;
    for (const content of section.hunkContent) {
      if (content.type === "context") {
        oldLine += content.lines;
        newLine += content.lines;
        previousWasChange = false;
        continue;
      }
      if (previousWasChange) {
        // Only pure deletions split on the old side. Replacements split on the new side.
        const side = content.additions > 0 ? "addition" : "deletion";
        selectors.push(
          `[data-line="${side === "addition" ? newLine : oldLine}"][data-line-type="change-${side}"]`,
        );
      }
      previousWasChange = true;
      oldLine += content.deletions;
      newLine += content.additions;
    }
  }
  // A background layer leaves review/focus shadows and the renderer's row metrics intact.
  return selectors.length
    ? `${selectors.join(",")} { background-image: linear-gradient(to bottom, #80808055 1px, transparent 1px); }`
    : "";
}
