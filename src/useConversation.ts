import { useMemo, useSyncExternalStore } from "react";
import type { Conversation } from "../shared/types";
import { latestVersion, useResource, resourceLabel } from "./api";
import { commentPublications } from "./commentPublications";
import { backgroundSaves } from "./optimisticSave";
import type { PullRequestRef } from "../server/trpc/refs";
import { reviewAlias } from "../shared/reviewAlias";
import { trpc } from "./trpc";

/** Refresh discussion without replacing an open thread or its composer with loading state. */
export function useConversation(pr: PullRequestRef) {
  const alias = reviewAlias(pr);
  const resource = useResource<Conversation>(
    {
      key: `${alias}/conversation`,
      label: resourceLabel("Load GitHub comments", pr),
      cached: (signal, refresh) => trpc.pr.conversation.query({ pr, refresh }, { signal }),
    },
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
    () => commentPublications.project(alias, resource.data, saves),
    [alias, resource.data, version, saves],
  );
  return { ...resource, data };
}
