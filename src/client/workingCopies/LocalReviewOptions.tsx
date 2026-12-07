import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ReviewIdentity } from "../../shared/reviews/reviews";
import type { LocalSnapshot } from "../../shared/workingCopies/workingCopies";
import { useResource, resourceLabel } from "../resources/resource";
import { activityKeys } from "../resources/activityKeys";
import { backgroundWrite } from "../resources/backgroundWrite";
import type { PullRequestRef, ReviewRef } from "../../server/trpc/refs";
import { reviewAlias } from "../../shared/reviewAlias";
import { trpc } from "../resources/trpc";

/**
 * Show the discovered GitHub PR beside the local review's options.
 *
 * Opening either review discovers associations from recorded immutable commit IDs.
 */
export function LocalReviewOptions(props: { snapshot: LocalSnapshot; review: ReviewRef }) {
  const resource = useReviewIdentity(props.review);
  const activityKey = activityKeys.newReview(reviewAlias(props.review));
  const [busy, setBusy] = useState(false);
  const identity = resource.data ?? props.snapshot.identity;
  const [owner, repo, number] = identity?.pr?.split("/") ?? [];

  /** A reused bookmark can start fresh even before its previous PR closes. */
  function startNew() {
    backgroundWrite({
      id: activityKey,
      activityKey,
      label: "Start new review",
      send: async () => {
        setBusy(true);
        try {
          await trpc.workingCopies.startReview.mutate({
            id: props.snapshot.workingCopy.id,
            bookmark: props.snapshot.bookmark || "",
          });
        } finally {
          setBusy(false);
        }
        // Reload once Activity records the save, so the unsaved-work warning does not stop it.
        setTimeout(() => window.location.reload());
      },
    });
  }

  return (
    <>
      {identity?.pr && (
        <a
          className="pr-github-link"
          href={`https://github.com/${owner}/${repo}/pull/${number}`}
          target="_blank"
          rel="noreferrer"
        >
          GitHub ↗
        </a>
      )}
      <ReviewOptions>
        {identity?.pr && (
          <a href={`/pr/${identity.pr}`} target="_blank" rel="noreferrer">
            Open linked PR ↗
          </a>
        )}
        <button disabled={busy} onClick={startNew}>
          Start new review
        </button>
      </ReviewOptions>
    </>
  );
}

/** Show the discovered local association without inferring it from branch names. */
export function LinkedLocalReview(props: { pr: PullRequestRef }) {
  const resource = useReviewIdentity(props.pr);
  const identity = resource.data;
  if (!identity?.local || identity.closed) return null;
  // The server derives the comparison base from the durable PR association.
  return (
    <ReviewOptions>
      <a
        href={`/workspaces/${identity.local.workingCopy}?${new URLSearchParams({ bookmark: identity.local.bookmark, changes: "all" })}`}
        target="_blank"
        rel="noreferrer"
      >
        Open linked bookmark ↗
      </a>
    </ReviewOptions>
  );
}

/** A menu that holds the review's less common actions, closed until the reader opens it. */
function ReviewOptions(props: { children: ReactNode }) {
  const menu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    /** Dismiss the popup when the reader returns to the diff. */
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !menu.current?.contains(event.target))
        menu.current?.removeAttribute("open");
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, []);

  return (
    <details
      ref={menu}
      className="review-options"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          menu.current?.removeAttribute("open");
          menu.current?.querySelector("summary")?.focus();
        }
      }}
    >
      <summary aria-label="Review options" title="Review options">
        ⋯
      </summary>
      <div className="review-options-menu">{props.children}</div>
    </details>
  );
}

/** Returning from the other view should reveal an association discovered in that tab. */
function useReviewIdentity(review: ReviewRef) {
  const alias = reviewAlias(review);
  const resource = useResource<ReviewIdentity>({
    key: `${alias}/identity`,
    label: resourceLabel("Find linked review", review),
    load: (signal) => trpc.review.findOrCreate.mutate({ review }, { signal }),
  });
  useEffect(() => {
    window.addEventListener("focus", resource.refresh);
    return () => window.removeEventListener("focus", resource.refresh);
  }, [alias]);
  return resource;
}
