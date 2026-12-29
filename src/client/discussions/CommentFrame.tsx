import {
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  type ReactNode,
  type RefObject,
} from "react";
import type { CommentSelection } from "./lineComments";
import { commentOverlayStyle, sourceLineBounds } from "./commentOverlayStyle";
import { ModalActivityContext, ModalBusyContext } from "../ui/ModalHeader";
import { diffContainer } from "../viewer/diffViewport";

/**
 * Show a thread in a dialog, inside file comments, or below the mobile diff.
 *
 * Embedded threads use the outer dialog's focus boundary and Back navigation, not a second modal.
 */
export function CommentFrame(props: {
  selection: CommentSelection;
  label: string;
  busy: boolean;
  composer: RefObject<HTMLTextAreaElement | null>;
  /** The thread's Activity keys, which the outer dialog's header claims while it embeds the thread. */
  activityKeys: readonly (string | undefined)[];
  children: ReactNode;
  onClose(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const setModalBusy = useContext(ModalBusyContext);
  const setModalActivity = useContext(ModalActivityContext);
  const embedded = props.selection.embedded;
  const activityKeys = props.activityKeys.filter((key) => key !== undefined);
  const joinedKeys = activityKeys.join("\n");

  useEffect(() => {
    setModalBusy?.(props.busy);
    return () => setModalBusy?.(false);
  }, [props.busy, setModalBusy]);

  // An embedded thread passes its keys to the outer dialog's header. A standalone dialog's own
  // header claims them instead; see `CommentHeader`.
  useLayoutEffect(() => {
    if (!embedded) return;
    setModalActivity?.(activityKeys);
    return () => setModalActivity?.([]);
  }, [embedded, joinedKeys, setModalActivity]);

  useLayoutEffect(() => {
    const anchor = props.selection.anchor;
    const element = dialog.current;
    const viewport = anchor?.viewport;
    const index = anchor?.row?.dataset.lineIndex;
    if (!element || !viewport || !index) return;
    const selector = `[data-content] > [data-line-index="${CSS.escape(index)}"]`;

    /** Update only dialog geometry; typing and comment rendering do not participate in scrolling. */
    function followLine() {
      // The diff can replace the row while scrolling or when Ask AI adds its first preview.
      // Look in the viewport because the original row can already be detached when the dialog opens.
      const row = diffContainer(viewport)?.shadowRoot?.querySelector<HTMLElement>(selector);
      if (!row) return;
      const bounds = sourceLineBounds(row);
      const style = commentOverlayStyle({
        ...props.selection,
        anchor: { ...anchor, top: bounds.top, bottom: bounds.bottom },
      });
      for (const key of ["top", "bottom", "maxHeight"] as const) {
        const value = style[key];
        element!.style[key] = typeof value === "number" ? `${value}px` : value;
      }
    }
    followLine();
    viewport.addEventListener("scroll", followLine);
    window.addEventListener("resize", followLine);
    return () => {
      viewport.removeEventListener("scroll", followLine);
      window.removeEventListener("resize", followLine);
    };
  }, [props.selection]);

  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement;
    element?.showModal();
    // Focus after opening so the native dialog does not select the close button instead.
    // Existing threads start in reading mode, where keys such as Space and R act on the thread.
    // The reader starts in the reply box only if they opened the thread to reply.
    const reader = props.selection.replying
      ? undefined
      : props.composer.current
          ?.closest("[data-comment-overlay], .comment-detail")
          ?.querySelector<HTMLElement>('[data-comment-message][data-selected="true"]');
    if (reader) reader.focus({ preventScroll: true });
    else focusComposer(props.composer.current);
    return () => {
      element?.close();
      if (element && previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  if (embedded || props.selection.docked)
    return (
      <section
        className="comment-detail"
        data-modal-scope={props.selection.docked ? "" : undefined}
        aria-label={props.label}
        aria-busy={props.busy}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !event.defaultPrevented) {
            event.preventDefault();
            event.stopPropagation();
            if (!props.busy) props.onClose();
          }
        }}
      >
        {props.children}
      </section>
    );

  const { path, side, line } = props.selection.line;
  return (
    <dialog
      ref={dialog}
      className="comment-overlay"
      data-comment-overlay
      aria-label={props.label}
      aria-description={`${path}, ${side === "LEFT" ? "old " : ""}line ${line}`}
      style={commentOverlayStyle(props.selection)}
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
      {props.children}
    </dialog>
  );
}

/** Focus a comment's text box so that the reader types after any text already in it. */
export function focusComposer(composer: HTMLTextAreaElement | null): void {
  if (!composer) return;
  composer.focus({ preventScroll: true });
  // `.focus()` puts the caret at offset 0, before a prefilled suggestion or an unsent draft.
  composer.setSelectionRange(composer.value.length, composer.value.length);
}
