import { useEffect, useRef, type ReactNode } from "react";
import { ModalHeader } from "../ui/ModalHeader";

/**
 * The PR overview's native modal dialog.
 *
 * Closing it returns focus to the inbox row that opened it.
 */
export function OverviewDialog(props: {
  title: string;
  /** The keys of the work inside the dialog, which its header shows in Activity. */
  activityKeys: readonly (string | undefined)[];
  children: ReactNode;
  busy?: boolean;
  onClose(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const element = dialog.current!;
    const previous = document.activeElement;
    // Reading the last thread can remove its badge while the modal is still open.
    const row = previous instanceof Element ? previous.closest(".pr-card") : null;
    element.showModal();
    return () => {
      element.close();
      const target =
        previous instanceof HTMLElement && previous.isConnected && previous.getClientRects().length
          ? previous
          : row?.querySelector<HTMLElement>(".card-title");
      target?.focus({ preventScroll: true });
    };
  }, []);

  return (
    <dialog
      ref={dialog}
      className="review-panel review-dialog"
      aria-label={props.title}
      onCancel={(event) => {
        event.preventDefault();
        if (!props.busy) props.onClose();
      }}
      onClick={(event) => {
        if (event.target !== event.currentTarget || props.busy) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        if (
          event.clientX < bounds.left ||
          event.clientX > bounds.right ||
          event.clientY < bounds.top ||
          event.clientY > bounds.bottom
        )
          props.onClose();
      }}
    >
      <ModalHeader
        title={props.title}
        closeLabel="Close PR overview"
        closeDisabled={props.busy}
        activityKeys={props.activityKeys}
        onClose={props.onClose}
        shortcuts={props.busy ? [] : [{ keys: "Escape", description: "Close overview" }]}
      />
      {props.children}
    </dialog>
  );
}
