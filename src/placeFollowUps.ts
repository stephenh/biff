import type { FileDiffMetadata } from "@pierre/diffs";
import type { ChangeBlock } from "../shared/changeProgress";
import { followUpKey, type FollowUp } from "../shared/followUps";
import { matchesChange } from "../shared/progress";
import { lineLocation } from "./navigation";

/** A follow-up placed in the current diff, which N and P step through. */
export interface FollowUpTarget {
  item: FollowUp;
  /** The current hunk a hunk follow-up flags. */
  block?: ChangeBlock;
  /** A thread on a file outside this diff sorts after every file. */
  fileIndex: number;
  line: number;
}

/**
 * Place a review's follow-ups in the current diff, in file and line order.
 *
 * A hunk follow-up whose hunk is no longer in the diff is left out. A thread follow-up keeps its
 * recorded line, even when that line is outdated, so the reader can still open it.
 */
export function placeFollowUps(
  items: FollowUp[],
  blocks: ChangeBlock[],
  files: FileDiffMetadata[],
): FollowUpTarget[] {
  return items
    .flatMap<FollowUpTarget>((item) => {
      if (item.type === "hunk") {
        const block = blocks.find((entry) => matchesChange(item, entry));
        return block
          ? [
              {
                item,
                block,
                fileIndex: block.fileIndex,
                line: lineLocation(files[block.fileIndex], block.selected)?.line ?? block.newLine,
              },
            ]
          : [];
      }
      const fileIndex = files.findIndex(
        (entry) => entry.name === item.location.path || entry.prevName === item.location.path,
      );
      return [
        {
          item,
          block: undefined,
          fileIndex: fileIndex < 0 ? files.length : fileIndex,
          line: item.location.line,
        },
      ];
    })
    .sort(
      (a, b) =>
        a.fileIndex - b.fileIndex ||
        a.line - b.line ||
        followUpKey(a.item).localeCompare(followUpKey(b.item)),
    );
}
