import { followUpKey, type FollowUp } from "../shared/followUps";
import type { FollowUpTarget } from "./placeFollowUps";
import { ModalHeader } from "./ModalHeader";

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
