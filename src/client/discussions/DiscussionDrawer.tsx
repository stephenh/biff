import type { ReactNode } from "react";
import { ModalHeader } from "../ui/ModalHeader";

/** List a review's local threads in a side panel that Escape or the X closes. */
export function DiscussionDrawer(props: {
  title: string;
  closeLabel: string;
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
      <ModalHeader title={props.title} closeLabel={props.closeLabel} onClose={props.onClose} />
      {props.children}
    </aside>
  );
}
