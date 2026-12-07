import { createContext, type ReactNode } from "react";
import { closeShortcuts, ShortcutHelp, type Shortcut } from "../app/shortcuts";
import { ActivityIndicator } from "../resources/ActivityIndicator";

// An embedded composer owns the save, but its outer dialog owns the X button.
export const ModalBusyContext = createContext<((busy: boolean) => void) | undefined>(undefined);
// An embedded composer reports its own Activity keys, but its outer dialog's header shows them.
export const ModalActivityContext = createContext<
  ((activityKeys: readonly string[]) => void) | undefined
>(undefined);

/**
 * A dialog's header: its title, Activity, shortcut help and close button. The dialog itself still
 * handles focus, closing and drafts.
 *
 * The header's Activity indicator shows the entries for `activityKeys` while `open`. A dialog that
 * mounts only while open can omit `open`; a popover stays mounted while closed, so it passes it.
 */
export function ModalHeader(props: {
  title: ReactNode;
  titleId?: string;
  closeLabel?: string;
  closeDisabled?: boolean;
  shortcuts?: Shortcut[];
  actions?: ReactNode;
  onClose?(): void;
  popoverTarget?: string;
  activity?: boolean;
  activityKeys?: readonly (string | undefined)[];
  open?: boolean;
}) {
  const activityKeys = props.activityKeys?.filter((key) => key !== undefined);
  return (
    <div className="modal-header">
      <h2 id={props.titleId}>{props.title}</h2>
      <div className="modal-header-actions">
        {props.actions}
        {props.activity !== false && (
          <ActivityIndicator activityKeys={activityKeys} open={props.open} />
        )}
        <ShortcutHelp shortcuts={props.shortcuts ?? (props.closeDisabled ? [] : closeShortcuts)} />
        <button
          type="button"
          className="modal-close"
          aria-label={props.closeLabel ?? "Close"}
          disabled={props.closeDisabled}
          onClick={props.onClose}
          popoverTarget={props.popoverTarget}
          popoverTargetAction={props.popoverTarget ? "hide" : undefined}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path
              d="m4 4 8 8M12 4l-8 8"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </div>
    </div>
  );
}
