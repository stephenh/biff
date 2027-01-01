import { useEffect, useState } from "react";
import type { ReconciliationStatus } from "../../shared/progress/reconciliation";
import { useActivity } from "../resources/activity";
import { activityKeys } from "../resources/activityKeys";
import type { ReviewRef } from "../../shared/reviews/reviews";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import { trpc } from "../resources/trpc";
import { errorMessage } from "../../shared/errors";
import { announceReviewEvent } from "../resources/resourceEvents";

/**
 * Poll the review's reconciliation job until it ends: every 2 seconds once the open file is
 * ready, every half second before.
 *
 * The viewer shows each file without waiting for this job. If someone pushes while the job runs,
 * the open diff stays readable.
 */
export function useReconciliation(
  review: ReviewRef | undefined,
  head: string | undefined,
  base: string | null,
  file: string,
) {
  const alias = review && reviewAlias(review);
  const [result, setResult] = useState<{ alias: string; status: ReconciliationStatus }>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const status =
    result && result.alias === alias && result.status.head === head && result.status.base === base
      ? result.status
      : undefined;
  useActivity({
    activityKey: alias ? activityKeys.reconciliation(alias) : undefined,
    label: status
      ? `Prepare review files · ${Object.values(status.files).filter((state) => state === "ready").length}/${Object.keys(status.files).length} ready`
      : "Prepare review files",
    loading: Boolean(review) && !error && (!status || status.state === "running"),
    error: error || status?.error,
    retry: () => void retry(),
  });

  useEffect(() => {
    if (!review || status?.state === "ready") return;
    const target = review;
    const key = reviewAlias(review);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let busy = false;
    let finished = false;
    setError("");

    /**
     * Read the job's status once, unless a read is running or the tab is hidden.
     *
     * A finished or failed job stops polling.
     */
    async function poll() {
      if (busy || finished || controller.signal.aborted || document.visibilityState === "hidden")
        return;
      clearTimeout(timer);
      busy = true;
      try {
        const next = await trpc.review.reconciliation.query(
          { review: target },
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        // Someone pushed, or the PR's base changed. The server now prepares the newer comparison and
        // won't report this one ready, so stop polling and ask the reader to reload.
        if (next.head !== head || next.base !== base) {
          setError("This review comparison changed. Refresh the page to load the latest diff.");
          finished = true;
          return;
        }
        setResult({ alias: key, status: next });
        finished = next.state === "ready" || next.state === "failed";
        if (!finished)
          timer = setTimeout(() => void poll(), next.files[file] === "ready" ? 2000 : 500);
      } catch (cause) {
        if (!controller.signal.aborted) {
          setError(errorMessage(cause));
          finished = true;
        }
      } finally {
        busy = false;
      }
    }

    void poll();
    document.addEventListener("visibilitychange", poll);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [alias, head, base, file, attempt]);

  /** Retry the same comparison without remounting the diff or discarding pending user work. */
  async function retry() {
    if (!review) return;
    try {
      await trpc.review.retryReconciliation.mutate({ review });
      announceReviewEvent("reconciliation-retry", reviewAlias(review));
      setAttempt((value) => value + 1);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }

  return {
    status,
    complete: !review || status?.state === "ready",
    error: error || status?.error,
    retry,
  };
}
