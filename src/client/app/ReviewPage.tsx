import { useState, type ReactNode } from "react";
import { ReviewProgressTarget } from "../progress/ReviewProgress";
import { BiffBrand, ReviewNavigation } from "./ShellNavigation";
import { SearchControlTarget } from "../viewer/Viewer";

/**
 * Lay out a review page: the toolbar with its title, progress, and actions, then the review itself.
 *
 * The viewer renders its progress ring and Find control into toolbar slots that this page owns.
 * Until the review loads, the page shows that it is loading or that loading failed.
 */
export function ReviewPage(props: {
  title: ReactNode;
  /**
   * Shown left of the progress bar. The time's width grows as it ticks, so placing it on the far
   * side keeps the bar from shifting.
   */
  activeTime?: ReactNode;
  /** Shown before the Find control, such as the linked local review. */
  status?: ReactNode;
  /** Shown after the Find control, such as panel buttons. */
  actions?: ReactNode;
  loaded: boolean;
  loading: boolean;
  error?: string;
  children: ReactNode;
}) {
  const [searchControlTarget, setSearchControlTarget] = useState<HTMLSpanElement | null>(null);
  const [reviewProgressTarget, setReviewProgressTarget] = useState<HTMLDivElement | null>(null);
  return (
    <SearchControlTarget.Provider value={searchControlTarget}>
      <ReviewProgressTarget.Provider value={reviewProgressTarget}>
        <section className="review-page">
          <div className="source-toolbar">
            <BiffBrand />
            <div className="review-title">{props.title}</div>
            <div className="review-progress-group">
              {props.activeTime}
              <div className="review-progress-slot" ref={setReviewProgressTarget} />
            </div>
            <div className="review-toolbar-actions">
              {props.status}
              <span ref={setSearchControlTarget} />
              {props.actions}
            </div>
            <ReviewNavigation />
          </div>
          {!props.loaded && <LoadState loading={props.loading} error={props.error} />}
          {props.children}
        </section>
      </ReviewProgressTarget.Provider>
    </SearchControlTarget.Provider>
  );
}

/** Explain why a review is not showing yet; Activity carries the error's Retry. */
function LoadState(props: { loading: boolean; error?: string }) {
  if (props.error)
    return <p className="empty-state">This review could not be loaded. Open Activity to retry.</p>;
  return props.loading ? (
    <p className="loading-state" role="status">
      Loading review…
    </p>
  ) : null;
}
