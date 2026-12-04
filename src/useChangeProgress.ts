import { useEffect, useMemo, useState } from "react";
import type { FileDiffMetadata } from "@pierre/diffs";
import {
  changeKey,
  isAutoReviewedFile,
  matchesChange,
  type ChangeIdentity,
  type ReviewedChange,
} from "../shared/progress";
import { identifyChanges, identifyMetadata, type ChangeBlock } from "../shared/changeProgress";
import { useResource, resourceLabel } from "./api";
import { useOptimisticSave } from "./useOptimisticSave";
import { notifyResource, useResourceEvents } from "./resourceEvents";
import type { ReviewRef } from "../server/trpc/refs";
import { reviewAlias } from "../shared/reviewAlias";
import { trpc } from "./trpc";

/** Preview per-file batches immediately; shared queues retain writes and retry across navigation. */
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
  const scope = `progress:${alias}`;
  const units = useMemo(() => [...blocks, ...metadata], [blocks, metadata]);
  const values = useMemo(
    () =>
      new Map(
        files.map((file) => [
          file.name,
          JSON.stringify(
            units
              .filter((unit) => unit.path === file.name)
              .map((unit) => [
                changeKey(unit),
                (saved ?? []).some((record) => matchesChange(record, unit)),
              ]),
          ),
        ]),
      ),
    [files, units, saved],
  );
  const queue = useOptimisticSave(scope, saved && identified ? values : new Map<string, string>());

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
      if (isAutoReviewedFile(unit.path)) return true;
      const current = new Map<string, boolean>(
        JSON.parse(queue.value(unit.path, values.get(unit.path) ?? "[]")),
      );
      return (
        current.get(changeKey(unit)) ?? (saved ?? []).some((record) => matchesChange(record, unit))
      );
    }
    return isReviewed;
  }, [saved, values, queue.version]);

  /** Space can advance in the same event; persistence never controls navigation. */
  function save(block: ChangeBlock, value: boolean, remember = true): boolean {
    const previous = reviewed(block);
    if (!persist(block.path, [block], value)) return false;
    setUndo(remember ? { block, reviewed: previous } : undefined);
    return true;
  }

  /** Exact fingerprints ignore context and coordinates but preserve whitespace and edit direction. */
  function saveMatching(block: ChangeBlock): ChangeBlock[] {
    const matching = blocks.filter(
      (candidate) => candidate.path === block.path && candidate.hash === block.hash,
    );
    if (
      !persist(
        block.path,
        matching,
        true,
        `Review ${matching.length} matching hunks in ${block.path}`,
      )
    )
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
        path,
        units.filter((unit) => unit.path === path),
        value,
      )
    )
      return false;
    setUndo(undefined);
    return true;
  }

  /** Serialize overlapping file/hunk actions per file; other files save independently. */
  function persist(
    path: string,
    changed: ChangeIdentity[],
    value: boolean,
    label = `Review ${path}`,
  ): boolean {
    if (!review || !head || !saved || !identified) return false;
    const confirmed = values.get(path) ?? "[]";
    const current = new Map<string, boolean>(JSON.parse(queue.intent(path, confirmed)));
    for (const unit of changed) current.set(changeKey(unit), value);
    const own = units.filter((unit) => unit.path === path);
    const intent = JSON.stringify(
      own.map((unit) => [changeKey(unit), current.get(changeKey(unit)) ?? false]),
    );
    queue.save(
      path,
      intent,
      confirmed,
      async (state, acknowledged, attempted) => {
        const desired = new Map<string, boolean>(JSON.parse(state));
        const previous = new Map<string, boolean>(JSON.parse(acknowledged));
        const uncertain = new Map<string, boolean>(JSON.parse(attempted ?? acknowledged));
        const changes = own
          .filter((identity) => {
            const key = changeKey(identity);
            return (
              desired.get(key) !== previous.get(key) || desired.get(key) !== uncertain.get(key)
            );
          })
          .map((identity) => ({ identity, reviewed: desired.get(changeKey(identity)) ?? false }));
        const records = await trpc.review.saveApprovals.mutate({ review, head, changes });
        // Different files save independently; a full response must not undo another file's acknowledgement.
        resource.setData((previous) => [
          ...(previous ?? []).filter((record) => record.path !== path),
          ...records.filter((record) => record.path === path),
        ]);
        notifyResource("biff-progress");
      },
      label,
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
    scope,
    ready: saved !== undefined && identified,
    error: error || resource.error,
    retry: resource.refresh,
  };
}
