import type { ReactNode } from "react";
import { ModalHeader } from "../ui/ModalHeader";

/** List a review's Biff threads in a side panel that Escape or the X closes. */
export function DiscussionDrawer(props: {
  title: string;
  closeLabel: string;
  /** The Activity keys of the drawer's work, such as loading local comments or flagging a follow-up. */
  activityKeys: readonly (string | undefined)[];
  children: ReactNode;
  onClose(): void;
}) {
  return (
    <aside
      className="review-panel"
      data-modal-scope
      aria-label="Local review discussion"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented) props.onClose();
      }}
    >
      <ModalHeader
        title={props.title}
        closeLabel={props.closeLabel}
        activityKeys={props.activityKeys}
        onClose={props.onClose}
      />
      {props.children}
    </aside>
  );
}
