import { useEffect } from "react";
import type { Discussion } from "../../shared/discussions/discussion";
import type { AgentSession } from "../../shared/agentSession";
import type { ReviewRef } from "../../server/trpc/refs";
import { trpc } from "./trpc";

const sender = crypto.randomUUID();

/**
 * Call `refresh` while the tab is visible. It runs when the tab gets focus or becomes visible,
 * every `interval` ms, and when any tab announces a change on `channel`.
 */
export function useResourceEvents(
  refresh: () => void,
  channel: string | undefined,
  interval?: number,
) {
  useEffect(() => {
    if (!channel) return;
    function refreshVisible() {
      if (document.visibilityState === "visible") refresh();
    }
    const updates = new BroadcastChannel(channel);
    // The window event already reached this tab; receiving our broadcast must not fetch twice.
    updates.onmessage = (event) => {
      if (event.data?.sender !== sender) refreshVisible();
    };
    window.addEventListener(channel, refreshVisible);
    window.addEventListener("focus", refreshVisible);
    document.addEventListener("visibilitychange", refreshVisible);
    const timer = interval ? window.setInterval(refreshVisible, interval) : undefined;
    return () => {
      updates.close();
      window.clearInterval(timer);
      window.removeEventListener(channel, refreshVisible);
      window.removeEventListener("focus", refreshVisible);
      document.removeEventListener("visibilitychange", refreshVisible);
    };
  }, [refresh, channel, interval]);
}

/**
 * Something that happened to a review, which parts of this tab that show the review react to.
 *
 * `reconciliation-retry` follows the reader's Retry of a failed reconciliation job, so failed reads
 * of that review load again. `review-submitted` follows a submitted GitHub review, so the hunk
 * history and the since-review labels reload.
 */
export type ReviewEvent = "reconciliation-retry" | "review-submitted";

/** Tell this tab's listeners that `event` happened to the review `alias`. Other tabs don't hear it. */
export function announceReviewEvent(event: ReviewEvent, alias: string) {
  window.dispatchEvent(new CustomEvent(`biff-${event}`, { detail: alias }));
}

/** Call `listener` with the review alias of each `event` in this tab, and return the unsubscribe. */
export function onReviewEvent(event: ReviewEvent, listener: (alias: string) => void): () => void {
  function handle(dispatched: Event) {
    listener((dispatched as CustomEvent<string>).detail);
  }
  window.addEventListener(`biff-${event}`, handle);
  return () => window.removeEventListener(`biff-${event}`, handle);
}

/** Notify this tab and other tabs once each, without turning a successful write into a reload. */
export function notifyResource(channel: string) {
  window.dispatchEvent(new Event(channel));
  const updates = new BroadcastChannel(channel);
  updates.postMessage({ sender });
  updates.close();
}

/**
 * Release HTTP/1.1 connections held by background review tabs.
 *
 * A few open reviews can otherwise exhaust the browser's per-origin pool. Both
 * review and discussion streams send current state when a visible tab reconnects.
 * `connect` opens a stream and returns the function that closes it.
 */
function subscribeVisible(connect: () => () => void): () => void {
  let close: (() => void) | undefined;

  /**
   * Connect while the tab is visible, focused or not, so side-by-side windows stay live.
   *
   * Disconnect when it hides.
   */
  function syncVisibility() {
    if (document.visibilityState === "visible") close ??= connect();
    else {
      close?.();
      close = undefined;
    }
  }

  document.addEventListener("visibilitychange", syncVisibility);
  syncVisibility();
  return () => {
    document.removeEventListener("visibilitychange", syncVisibility);
    close?.();
    close = undefined;
  };
}

/**
 * Follow an agent session while the tab is visible, receiving the whole session after each change.
 *
 * `onError` reports a lost connection, which the client retries on its own, or a stream that failed outright.
 */
export function subscribeAgentSession(
  id: string,
  onData: (session: AgentSession) => void,
  onError: () => void,
): () => void {
  return subscribeVisible(() => {
    const subscription = trpc.agentSessions.updates.subscribe(
      { id },
      {
        onData,
        onError,
        onConnectionStateChange: (state) => {
          if (state.state === "connecting" && state.error) onError();
        },
      },
    );
    return () => subscription.unsubscribe();
  });
}

/** Follow a review's local discussion while the tab is visible, receiving the whole discussion after each change. */
export function subscribeDiscussion(
  ref: ReviewRef,
  onData: (discussion: Discussion) => void,
): () => void {
  return subscribeVisible(() => {
    const subscription = trpc.review.discussionUpdates.subscribe({ review: ref }, { onData });
    return () => subscription.unsubscribe();
  });
}
