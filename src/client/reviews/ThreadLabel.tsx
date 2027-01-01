import type { ReactElement } from "react";
import type { ThreadMarker } from "./lineComments";

/** Use the same icon and label in thread lists as in the diff's shadow root. */
export function ThreadLabel(props: { marker: ThreadMarker }): ReactElement {
  const marker = props.marker;
  return (
    <span
      className="thread-label"
      data-thread-type={marker.type}
      data-flavor={marker.flavor}
      data-busy={marker.busy || undefined}
    >
      {marker.label}
    </span>
  );
}
