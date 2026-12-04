import { useMemo, useSyncExternalStore } from "react";
import type { Conversation } from "../shared/types";
import { latestVersion, useResource, resourceLabel } from "./api";
import { commentPublications } from "./commentPublications";
import { backgroundSaves } from "./optimisticSave";
import { pullRequestRef } from "./reviewRefs";
import { trpc } from "./trpc";

/** Refresh discussion without replacing an open thread or its composer with loading state. */
export function useConversation(endpoint: string) {
  const pr = pullRequestRef(endpoint);
  const resource = useResource<Conversation>(
    pr
      ? {
          key: `${endpoint}/conversation`,
          label: resourceLabel("Load GitHub comments", pr),
          cached: (signal, refresh) => trpc.pr.conversation.query({ pr, refresh }, { signal }),
        }
      : null,
    { reconcile: latestVersion },
  );
  const version = useSyncExternalStore(
    (listener) => commentPublications.subscribe(listener),
    () => commentPublications.getSnapshot(),
  );
  const saves = useSyncExternalStore(
    (listener) => backgroundSaves.subscribe(listener),
    () => backgroundSaves.getSnapshot(),
  );
  const data = useMemo(
    () => commentPublications.project(endpoint, resource.data, saves),
    [endpoint, resource.data, version, saves],
  );
  return { ...resource, data };
}
