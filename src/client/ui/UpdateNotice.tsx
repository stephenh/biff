/**
 * Tell the reader that a newer version of the open review exists, and let them choose when to load
 * it.
 *
 * `label` is the button's text, such as "2 new commits" or "Update available". `description` says
 * what loading does, or why the button is disabled.
 */
export function UpdateNotice(props: {
  /** The notice's accessible name, such as "PR update". */
  name: string;
  label: string;
  description: string;
  disabled?: boolean;
  onLoad(): void;
}) {
  return (
    <span className="update-notice" role="status" aria-label={props.name} title={props.description}>
      <button type="button" disabled={props.disabled} onClick={props.onLoad}>
        <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="8" cy="8" r="6" />
          <path d="M8 7v4m0-7v.5" />
        </svg>
        {props.label}
      </button>
      <span className="sr-only">{props.description}</span>
    </span>
  );
}
