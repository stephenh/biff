import { useEffect, useMemo, useState } from "react";
import type { FileDiffMetadata } from "@pierre/diffs";
import { isAutoReviewedFile, type ReviewedHunk } from "../../shared/reviews/logicalHunks";
import {
  identifyHunks,
  identifyMetadata,
  type RenderedHunk,
  type RenderedMetadata,
  matchesHunk,
  type HunkIdentity,
} from "../../shared/diffs/hunkIdentity";
import { useResource, resourceLabel } from "../resources/resource";
import { notifyResource, useResourceEvents } from "../resources/resourceEvents";
import type { ReviewRef } from "../../shared/reviews/reviews";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import { trpc } from "../resources/trpc";

export interface HunkProgress {
  hunks: RenderedHunk[];
  metadata: RenderedMetadata[];
  approvals: ReviewedHunk[] | undefined;
  reviewed(unit: HunkIdentity): boolean;
  save(hunk: HunkIdentity, value: boolean, remember?: boolean): boolean;
  saveMatching(hunk: RenderedHunk): RenderedHunk[];
  saveFile(fileIndex: number, value: boolean): boolean;
  undo: { hunk: HunkIdentity; reviewed: boolean } | undefined;
  activityKey: string;
  ready: boolean;
  error: string | undefined;
  retry(): void;
}

/** Show approvals immediately; saves run in the background and never hold up navigation. */
export function useLogicalHunks(
  files: FileDiffMetadata[],
  review?: ReviewRef,
  head?: string,
): HunkProgress {
  const alias = review && reviewAlias(review);
  const resource = useResource<ReviewedHunk[]>(
    review
      ? {
          key: `${alias}/progress`,
          label: resourceLabel("Load review progress", review),
          load: (signal) => trpc.review.approvals.query({ review }, { signal }),
        }
      : null,
  );
  const [hunks, setHunks] = useState<RenderedHunk[]>([]);
  const [metadata, setMetadata] = useState<RenderedMetadata[]>([]);
  const [identified, setIdentified] = useState(false);
  const saved = resource.data;
  const [error, setError] = useState("");
  const [undo, setUndo] = useState<HunkProgress["undo"]>();

  useEffect(() => {
    let active = true;
    setIdentified(false);
    if (review)
      void identifyHunks(files)
        .then(async (result) => {
          const extra = await identifyMetadata(files, head);
          if (active) {
            setHunks(result);
            setMetadata(extra);
            setIdentified(true);
          }
        })
        .catch((cause) => {
          if (active) setError(String(cause));
        });
    return () => {
      active = false;
    };
  }, [files, alias, head]);
  // Local and PR URLs differ even when their durable review is shared.
  useResourceEvents(resource.refreshQuiet, review ? "biff-progress" : undefined);

  const reviewed = useMemo(() => {
    /**
     * Whether a hunk is approved: an auto-reviewed file, or a saved approval that matches it.
     *
     * See `matchesHunk`.
     */
    function isReviewed(unit: HunkIdentity) {
      return (
        isAutoReviewedFile(unit.path) || (saved ?? []).some((record) => matchesHunk(record, unit))
      );
    }
    return isReviewed;
  }, [saved]);

  /** Space can advance in the same event; persistence never controls navigation. */
  function save(hunk: HunkIdentity, value: boolean, remember = true): boolean {
    const previous = reviewed(hunk);
    if (!persist([hunk], value, `Review ${hunk.path}`)) return false;
    setUndo(remember ? { hunk, reviewed: previous } : undefined);
    return true;
  }

  /**
   * Approve every hunk in the file with the same hash as `hunk`, wherever it moved, and return
   * them.
   */
  function saveMatching(hunk: RenderedHunk): RenderedHunk[] {
    const matching = hunks.filter(
      (candidate) => candidate.path === hunk.path && candidate.hash === hunk.hash,
    );
    if (!persist(matching, true, `Review ${matching.length} matching hunks in ${hunk.path}`))
      return [];
    setUndo(undefined);
    return matching;
  }

  /**
   * Save the entry's text and the path's shared metadata in one batch.
   *
   * Returns false, and saves nothing, until the saved progress and the hunks are ready.
   */
  function saveFile(fileIndex: number, value: boolean): boolean {
    const path = files[fileIndex]?.name;
    if (
      !path ||
      !persist(
        [
          ...hunks.filter((hunk) => hunk.fileIndex === fileIndex),
          ...metadata.filter((unit) => unit.path === path),
        ],
        value,
        `Review ${path}`,
      )
    )
      return false;
    setUndo(undefined);
    return true;
  }

  /** Show the approvals now and save them as one batch. */
  function persist(changed: HunkIdentity[], value: boolean, label: string): boolean {
    if (!review || !head || !saved || !identified) return false;
    const changes = changed.map((identity) => ({
      identity: unitIdentity(identity),
      reviewed: value,
    }));
    resource.mutate(
      label,
      (records) => approve(records ?? [], changes, head),
      async () => {
        const records = await trpc.review.saveApprovals.mutate({ review, head, changes });
        notifyResource("biff-progress");
        return records;
      },
    );
    return true;
  }

  return {
    hunks,
    metadata,
    approvals: saved,
    reviewed,
    save,
    saveMatching,
    saveFile,
    undo,
    activityKey: resource.activityKey,
    ready: saved !== undefined && identified,
    error: error || resource.error,
    retry: resource.refresh,
  };
}

/** Only the fields the server stores, not a rendered hunk's navigation coordinates. */
function unitIdentity(unit: HunkIdentity): HunkIdentity {
  return {
    path: unit.path,
    hash: unit.hash,
    oldLine: unit.oldLine,
    newLine: unit.newLine,
    duplicate: unit.duplicate,
    ...(unit.kind ? { kind: unit.kind } : {}),
  };
}

/** The approvals after a batch, as the server will record them. */
function approve(
  records: ReviewedHunk[],
  changes: { identity: HunkIdentity; reviewed: boolean }[],
  head: string,
): ReviewedHunk[] {
  const reviewedAt = new Date().toISOString();
  return [
    ...records.filter((record) => !changes.some((change) => matchesHunk(record, change.identity))),
    ...changes
      .filter((change) => change.reviewed)
      .map((change) => ({ ...change.identity, head, reviewedAt })),
  ];
}
