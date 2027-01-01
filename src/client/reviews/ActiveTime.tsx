import { useEffect } from "react";
import { formatActiveTime, type ActiveTimeSummary } from "../../shared/reviews/reviewActiveTime";
import {
  ActiveTimeTracker,
  activeTimeChannel,
  flushActiveTime,
  saveActiveTime,
} from "./activeTimeTracker";
import { useResource, resourceLabel } from "../resources/resource";
import { useResourceEvents } from "../resources/resourceEvents";
import type { ReviewRef } from "../../shared/reviews/reviews";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import { trpc } from "../resources/trpc";

/** Heartbeats are also flush points; the tracker computes exact ends from the last input. */
const heartbeatMs = 30_000;
const inputEvents = ["pointermove", "pointerdown", "wheel", "keydown"] as const;

/** Record attention on this review and show its total active time. */
export function ActiveTime(props: { review: ReviewRef; head: string | null }) {
  const review = props.review;
  const summary = useResource<ActiveTimeSummary>({
    key: `${reviewAlias(review)}/active-time`,
    label: resourceLabel("Load review time", review),
    load: (signal) => trpc.review.activeTime.query({ review }, { signal }),
  });
  useResourceEvents(summary.refreshQuiet, activeTimeChannel);
  useActiveTimeTracking(review, props.head);

  const totalMs = summary.data?.totalMs ?? 0;
  if (!totalMs) return null;
  return (
    <span className="active-time" title={activeTimeTitle(summary.data!)}>
      {formatActiveTime(totalMs)}
    </span>
  );
}

/**
 * Count time only while this tab is visible, focused, and receiving recent input.
 *
 * Requiring focus means two reviews visible side by side cannot both earn time.
 * A changed review or head ends the current segment through effect cleanup.
 */
function useActiveTimeTracking(review: ReviewRef, head: string | null) {
  const alias = reviewAlias(review);
  useEffect(() => {
    const tracker = new ActiveTimeTracker();

    function attentive() {
      return document.visibilityState === "visible" && document.hasFocus();
    }
    function input() {
      if (attentive()) tracker.input(Date.now(), head);
    }
    function persist() {
      saveActiveTime(review, tracker.take());
    }
    function heartbeat() {
      tracker.tick(Date.now());
      persist();
      void flushActiveTime();
    }
    function pause() {
      tracker.stop(Date.now());
      persist();
      void flushActiveTime();
    }
    function attentionChanged() {
      if (attentive()) input();
      else pause();
    }

    // Scroll does not bubble, so capture it from every scrolling element.
    for (const type of inputEvents)
      window.addEventListener(type, input, { capture: true, passive: true });
    document.addEventListener("scroll", input, { capture: true, passive: true });
    document.addEventListener("selectionchange", input);
    window.addEventListener("focus", attentionChanged);
    window.addEventListener("blur", attentionChanged);
    document.addEventListener("visibilitychange", attentionChanged);
    window.addEventListener("pagehide", pause);
    const timer = window.setInterval(heartbeat, heartbeatMs);

    // Send leftovers from earlier page loads, and count opening a review in a focused tab.
    void flushActiveTime();
    input();

    return () => {
      for (const type of inputEvents) window.removeEventListener(type, input, { capture: true });
      document.removeEventListener("scroll", input, { capture: true });
      document.removeEventListener("selectionchange", input);
      window.removeEventListener("focus", attentionChanged);
      window.removeEventListener("blur", attentionChanged);
      document.removeEventListener("visibilitychange", attentionChanged);
      window.removeEventListener("pagehide", pause);
      window.clearInterval(timer);
      pause();
    };
  }, [alias, head]);
}

/** I.e. "Active review time · a1b2c3d4: 30m · e5f6a7b8: 12m". */
function activeTimeTitle(summary: ActiveTimeSummary): string {
  const revisions =
    summary.byHead.length > 1
      ? summary.byHead.map(
          (entry) => `${entry.head?.slice(0, 8) ?? "unknown"}: ${formatActiveTime(entry.ms)}`,
        )
      : [];
  return ["Active review time", ...revisions].join(" · ");
}
