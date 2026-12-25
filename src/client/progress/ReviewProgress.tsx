import { createContext } from "react";
import { ProgressRing } from "../ui/ProgressRing";
import { useMediaQuery } from "../ui/reactHooks";

/** Both review headers host the viewer's progress without duplicating its saved state. */
export const ReviewProgressTarget = createContext<HTMLElement | null>(null);

/**
 * Show completion across all reviewable hunks in the displayed diff.
 *
 * A wide window shows a bar below the count. A narrower one shows the ring from the PR lists above
 * the count.
 */
export function ReviewProgress(props: { reviewed: number; total: number; ready: boolean }) {
  const label = props.ready
    ? `${props.reviewed} of ${props.total} hunks reviewed`
    : "Loading review progress";
  const fraction = props.ready ? (props.total ? props.reviewed / props.total : 1) : 0;
  // The bar takes 140px from the title. The widest screen of an iPad mini is 1133px, so this cutoff
  // gives it the ring in both orientations.
  const ring = useMediaQuery("(max-width: 1200px)");
  return (
    <div
      className="review-progress"
      role="progressbar"
      aria-label="Overall review progress"
      aria-valuemin={0}
      aria-valuemax={Math.max(1, props.total)}
      aria-valuenow={props.ready ? props.reviewed : undefined}
      aria-valuetext={label}
      title={label}
    >
      {ring ? (
        <div className="review-progress-ring">
          <ProgressRing fraction={fraction} />
          <span aria-hidden="true">{props.ready ? `${props.reviewed}/${props.total}` : "…"}</span>
        </div>
      ) : (
        <>
          <div className="review-progress-label" aria-hidden="true">
            <span>Hunks reviewed</span>
            <span>{props.ready ? `${props.reviewed} / ${props.total}` : "…"}</span>
          </div>
          <div className="review-progress-track" aria-hidden="true">
            <div className="review-progress-fill" style={{ transform: `scaleX(${fraction})` }} />
          </div>
        </>
      )}
    </div>
  );
}
