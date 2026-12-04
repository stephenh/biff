import { useEffect, useMemo, useState } from "react";
import type { FileDiffMetadata } from "@pierre/diffs";
import {
  isAutoReviewedFile,
  matchesChange,
  type ChangeIdentity,
  type ReviewedChange,
} from "../shared/progress";
import { identifyChanges, identifyMetadata, type ChangeBlock } from "../shared/changeProgress";
import { useResource, resourceLabel } from "./api";
import { notifyResource, useResourceEvents } from "./resourceEvents";
import type { ReviewRef } from "../server/trpc/refs";
import { reviewAlias } from "../shared/reviewAlias";
import { trpc } from "./trpc";

/** Show approvals immediately; saves run in the background and never hold up navigation. */
export function useChangeProgress(files: FileDiffMetadata[], review?: ReviewRef, head?: string) {
  const alias = review && reviewAlias(review);
  const resource = useResource<ReviewedChange[]>(
    review
      ? {
          key: `${alias}/progress`,
          label: resourceLabel("Load review progress", review),
          load: (signal) => trpc.review.approvals.query({ review }, { signal }),
        }
      : null,
  );
  const [blocks, setBlocks] = useState<ChangeBlock[]>([]);
  const [metadata, setMetadata] = useState<ChangeIdentity[]>([]);
  const [identified, setIdentified] = useState(false);
  const saved = resource.data;
  const [error, setError] = useState("");
  const [undo, setUndo] = useState<{ block: ChangeBlock; reviewed: boolean }>();
  const units = useMemo(() => [...blocks, ...metadata], [blocks, metadata]);

  useEffect(() => {
    let active = true;
    setIdentified(false);
    if (review)
      void identifyChanges(files)
        .then(async (result) => {
          const extra = await identifyMetadata(files, head);
          if (active) {
            setBlocks(result);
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
    /** Carry unique approvals across line shifts while respecting duplicate coordinates. */
    function isReviewed(unit: ChangeIdentity) {
      return (
        isAutoReviewedFile(unit.path) || (saved ?? []).some((record) => matchesChange(record, unit))
      );
    }
    return isReviewed;
  }, [saved]);

  /** Space can advance in the same event; persistence never controls navigation. */
  function save(block: ChangeBlock, value: boolean, remember = true): boolean {
    const previous = reviewed(block);
    if (!persist([block], value, `Review ${block.path}`)) return false;
    setUndo(remember ? { block, reviewed: previous } : undefined);
    return true;
  }

  /** Exact fingerprints ignore context and coordinates but preserve whitespace and edit direction. */
  function saveMatching(block: ChangeBlock): ChangeBlock[] {
    const matching = blocks.filter(
      (candidate) => candidate.path === block.path && candidate.hash === block.hash,
    );
    if (!persist(matching, true, `Review ${matching.length} matching hunks in ${block.path}`))
      return [];
    setUndo(undefined);
    return matching;
  }

  /** File actions are atomic batches of text and non-text review units. */
  function saveFile(fileIndex: number, value: boolean): boolean {
    const path = files[fileIndex]?.name;
    if (
      !path ||
      !persist(
        units.filter((unit) => unit.path === path),
        value,
        `Review ${path}`,
      )
    )
      return false;
    setUndo(undefined);
    return true;
  }

  /** Show the approvals now and save them as one batch. */
  function persist(changed: ChangeIdentity[], value: boolean, label: string): boolean {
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
    blocks,
    metadata,
    reviewed,
    save,
    saveMatching,
    saveFile,
    undo,
    scope: resource.activity,
    ready: saved !== undefined && identified,
    error: error || resource.error,
    retry: resource.refresh,
  };
}

/** Only the fields the server stores, not a rendered block's navigation coordinates. */
function unitIdentity(unit: ChangeIdentity): ChangeIdentity {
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
  records: ReviewedChange[],
  changes: { identity: ChangeIdentity; reviewed: boolean }[],
  head: string,
): ReviewedChange[] {
  const reviewedAt = new Date().toISOString();
  return [
    ...records.filter(
      (record) => !changes.some((change) => matchesChange(record, change.identity)),
    ),
    ...changes
      .filter((change) => change.reviewed)
      .map((change) => ({ ...change.identity, head, reviewedAt })),
  ];
}
