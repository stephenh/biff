import { useEffect } from "react";
import type { ViewedFiles } from "../shared/types";
import { useResource, resourceLabel } from "./api";
import { Viewer, type ViewerProps } from "./Viewer";
import { ActivityStatus } from "./ActivityStatus";
import type { PullRequestRef } from "../server/trpc/refs";
import { reviewAlias } from "../shared/reviewAlias";
import { trpc } from "./trpc";

/** Display backend-owned GitHub synchronization; browser navigation cannot abandon its retries. */
export function GitHubViewer(props: ViewerProps & { pr: PullRequestRef }) {
  const pr = props.pr;
  const alias = reviewAlias(pr);
  const resource = useResource<ViewedFiles>({
    key: `${alias}/viewed`,
    label: resourceLabel("Read GitHub Viewed status", pr),
    load: (signal) => trpc.pr.viewed.query({ pr }, { signal }),
  });

  useEffect(() => {
    const timer = window.setInterval(resource.refreshQuiet, 5000);
    const updates = new BroadcastChannel("biff-progress");
    updates.onmessage = resource.refreshQuiet;
    return () => {
      window.clearInterval(timer);
      updates.close();
    };
  }, [alias]);

  /** Retry the durable server job; its answer replaces the status, so a new failure shows below. */
  function retry() {
    resource.mutate(
      "Retry GitHub Viewed synchronization",
      (current) => current && { ...current, syncing: true },
      () => trpc.pr.retryViewedSync.mutate({ pr }),
    );
  }

  return (
    <>
      <ActivityStatus
        label="Synchronize GitHub Viewed flags"
        kind="syncing"
        loading={resource.data?.syncing}
        error={resource.data?.syncError}
        retry={retry}
      />
      {resource.data?.syncErrors?.map((entry) => (
        <ActivityStatus
          key={entry.path}
          label={`GitHub Viewed · ${entry.path}`}
          error={entry.error}
          retry={retry}
        />
      ))}
      <Viewer {...props} review={pr} historical viewedFiles={resource.data?.files} />
    </>
  );
}
