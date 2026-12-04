import { useRef } from "react";
import type { FollowUp } from "../shared/followUps";
import type { ChangeIdentity } from "../shared/progress";
import { matchesChange } from "../shared/progress";
import { useResource, resourceLabel } from "./api";
import { useSaveFeedback } from "./useSaveFeedback";
import { notifyResource, useResourceEvents } from "./resourceEvents";
import { reviewRef } from "./reviewRefs";
import { trpc } from "./trpc";
import type { FollowUpTarget } from "../server/trpc/review";

/** Keep personal flags synchronized across the diff, thread dialogs, and other tabs. */
export function useFollowUps(endpoint?: string) {
  const ref = endpoint ? reviewRef(endpoint) : undefined;
  const resource = useResource<FollowUp[]>(
    ref
      ? {
          key: `${endpoint}/follow-ups`,
          label: resourceLabel("Load follow-ups", ref),
          load: (signal) => trpc.review.followUps.query({ review: ref }, { signal }),
        }
      : null,
  );
  const saved = resource.data;
  const scope = `follow-up:${endpoint}`;
  const { busy, setBusy, setError } = useSaveFeedback(scope, "Save follow-up", retry);
  const writing = useRef(false);
  const lastWrite = useRef<FollowUpWrite>(undefined);
  useResourceEvents(resource.refreshQuiet, endpoint ? "biff-follow-ups" : undefined);

  /** Publish only after the server has committed the follow-up and any accompanying completion. */
  async function save(write: FollowUpWrite): Promise<boolean> {
    if (!ref || writing.current) return false;
    writing.current = true;
    lastWrite.current = write;
    setBusy(true);
    setError("");
    try {
      resource.setData(await trpc.review.setFollowUp.mutate({ review: ref, ...write }));
      notifyResource("biff-follow-ups");
      notifyResource("biff-progress");
      return true;
    } catch (cause) {
      setError((cause as Error).message);
      return false;
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }

  function hasHunk(block: ChangeIdentity) {
    return (saved ?? []).some((item) => item.type === "hunk" && matchesChange(item, block));
  }
  function hasThread(id: string) {
    return (saved ?? []).some(
      (item) => item.type === "thread" && (item.id === id || `github:${item.githubId}` === id),
    );
  }
  function hunk(block: ChangeIdentity, head: string, enabled: boolean) {
    return save({ enabled, target: { type: "hunk", identity: block, head } });
  }
  function thread(id: string, enabled: boolean) {
    return save({ enabled, target: { type: "thread", id } });
  }
  /** Replay an explicit set operation, or reload when the failure preceded any edit. */
  function retry() {
    if (lastWrite.current !== undefined) void save(lastWrite.current);
  }
  return {
    items: saved ?? [],
    ready: saved !== undefined,
    busy,
    scope,
    activity: resource.activity,
    hasHunk,
    hasThread,
    hunk,
    thread,
  };
}

/** One flag change, replayed as is when the reader retries a failed save. */
interface FollowUpWrite {
  enabled: boolean;
  target: FollowUpTarget;
}
