import type { JSX } from "react";
import { FileDiff, VirtualizerContext } from "@pierre/diffs/react";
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
  const onRender = useStableCallback<
    Parameters<NonNullable<FileDiffOptions<undefined, undefined>["onPostRender"]>>,
    void
  >((node, instance, phase) => {
    selection.onRender(node, instance, phase);
    symbols(node, instance, phase);
    props.options.onPostRender?.(node, instance, phase);
  });
  return (
    <VirtualizerContext.Provider value={props.virtualizer}>
      <FileDiff
        fileDiff={fullSourceDiff(props.file.original, props.contents)}
        metrics={props.metrics}
        options={{
          ...diffHighlightOptions,
          themeType: "dark",
          diffStyle: "unified",
          diffIndicators: "bars",
          overflow: "wrap",
          disableFileHeader: true,
          hunkSeparators: "line-info",
          ...props.options,
          onPostRender: onRender,
        }}
      />
      {selection.status}
    </VirtualizerContext.Provider>
  );
}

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
