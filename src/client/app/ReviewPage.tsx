import { useState, type ReactNode } from "react";
import { ReviewProgressTarget } from "../progress/ReviewProgress";
import { BiffMenu, ReviewNavigation } from "./ShellNavigation";

/**
 * Lay out a review page: the toolbar with its title, progress, and actions, then the review itself.
 *
 * The viewer renders the review's progress into a toolbar slot that belongs to this page.
 * Until the review loads, the page shows that it is loading or that loading failed.
 */
export function ReviewPage(props: {
  title: ReactNode;
  /** The picker for all of a PR's changes or one commit, shown left of the active time. */
  range?: ReactNode;
  /**
   * Shown left of the review's progress. The time's width grows as it ticks, so placing it on the
   * far side keeps the progress from shifting.
   */
  activeTime?: ReactNode;
  /** Shown before the actions, such as the linked local review. */
  status?: ReactNode;
  /** Shown after the status, such as panel buttons. */
  actions?: ReactNode;
  loaded: boolean;
  loading: boolean;
  error?: string;
  children: ReactNode;
}) {
  const [reviewProgressTarget, setReviewProgressTarget] = useState<HTMLDivElement | null>(null);
  return (
    <ReviewProgressTarget.Provider value={reviewProgressTarget}>
      <section className="review-page">
        <div className="source-toolbar">
          <BiffMenu />
          <div className="review-title">{props.title}</div>
          <div className="review-progress-group">
            {props.range}
            {props.activeTime}
            <div className="review-progress-slot" ref={setReviewProgressTarget} />
          </div>
          <div className="review-toolbar-actions">
            {props.status}
            {props.actions}
          </div>
          <ReviewNavigation />
        </div>
        {!props.loaded && <LoadState loading={props.loading} error={props.error} />}
        {props.children}
      </section>
    </ReviewProgressTarget.Provider>
  );
}

/** Explain why a review is not showing yet; Activity carries the error's Retry. */
function LoadState(props: { loading: boolean; error?: string }) {
  if (props.error)
    return (
      <div className="empty-state" role="alert">
        <h2>This review could not be loaded</h2>
        <p className="review-load-error">{props.error}</p>
        Open Activity to retry.
      </div>
    );
  return props.loading ? (
    <p className="loading-state" role="status">
      Loading review…
    </p>
  ) : null;
}
