import { useId, type ReactNode } from "react";
import { FileToolbarIcon } from "./FileToolbarIcon";

/**
 * The file controls, such as Find, as a row of icons or as a menu behind a … button.
 *
 * When the row fits, CSS shows it. Otherwise, CSS shows the … button, which opens the controls as a
 * menu. The menu shows each button's aria-label beside its icon.
 */
export function FileTools(props: { children: ReactNode }) {
  const id = useId();
  return (
    <>
      <button
        className="file-tools-toggle"
        popoverTarget={id}
        title="More file controls"
        aria-label="More file controls"
      >
        <FileToolbarIcon icon="more" />
      </button>
      <div
        id={id}
        className="file-tools"
        popover="auto"
        // A click inside a popover doesn't close it, so close the menu once the reader chooses a
        // control. In the icon row, the popover isn't open, so this does nothing.
        onClick={(event) => event.currentTarget.hidePopover()}
      >
        {props.children}
      </div>
    </>
  );
}
