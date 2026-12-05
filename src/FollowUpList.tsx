import { followUpKey, type FollowUp } from "../shared/followUps";
import { ModalHeader } from "./ModalHeader";
import type { FileDiffMetadata } from "@pierre/diffs";
import type { ChangeBlock } from "../shared/changeProgress";
import { matchesChange } from "../shared/progress";
import { lineLocation } from "./navigation";

/** List a review's follow-ups so the reader can open or clear each one. */
export function FollowUpList(props: {
  targets: FollowUpTarget[];
  onOpen(item: FollowUp): void;
  onClear(item: FollowUp): void;
  onClose(): void;
}) {
  return (
    <aside
      className="follow-up-list"
      data-modal-scope
      aria-label="Follow-ups"
      onKeyDown={(event) => {
        if (event.key === "Escape") props.onClose();
      }}
    >
      <ModalHeader
        title={`Follow-ups (${props.targets.length})`}
        closeLabel="Close follow-ups"
        onClose={props.onClose}
      />
      {!props.targets.length && (
        <p>
          No follow-ups in this review. Press <kbd>!</kbd> on a hunk, or flag a thread.
        </p>
      )}
      {props.targets.map((target) => (
        <div className="follow-up-entry" key={followUpKey(target.item)}>
          <button onClick={() => props.onOpen(target.item)}>
            {target.item.type === "hunk"
              ? `${target.item.path}:${target.line} · Hunk`
              : `${target.item.location.path}:${target.line} · ${target.item.label}`}
          </button>
          <button aria-label="Clear follow-up" onClick={() => props.onClear(target.item)}>
            Clear
          </button>
        </div>
      ))}
    </aside>
  );
}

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
