/**
 * The button that reloads the page, to load the review's latest changes or a new release of Biff.
 *
 * The home screen app has no browser toolbar, so the reader has no other reload button.
 */
export function ReloadButton() {
  return (
    <button
      type="button"
      className="reload-button"
      aria-label="Reload Biff"
      onClick={() => window.location.reload()}
    >
      <svg
        width="20"
        height="20"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M20 11a8 8 0 1 0-.7 4.4M20 5v6h-6" />
      </svg>
    </button>
  );
}
