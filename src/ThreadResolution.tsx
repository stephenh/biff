import type { DiscussionComment } from "../shared/types";
import { ActivityScope } from "./ActivityStatus";
import { useSaveFeedback } from "./useSaveFeedback";
import type { PullRequestRef } from "../server/trpc/refs";
import { reviewAlias } from "../shared/reviewAlias";
import { trpc } from "./trpc";

/** Change the GitHub thread itself, retaining the previous state if GitHub rejects the write. */
export function ThreadResolution(props: {
  pr: PullRequestRef;
  thread: DiscussionComment["reviewThread"];
  keys: string[];
  onChanged(): void;
}) {
  const scope = `thread-action:${reviewAlias(props.pr)}:${props.thread?.id}`;
  const { busy, setBusy, setError } = useSaveFeedback(
    scope,
    "Change thread resolution",
    () => void toggle(),
  );
  const thread = props.thread;
  if (!thread) return null;

  /** Reload authoritative permissions and resolution state after the mutation succeeds. */
  async function toggle() {
    if (!thread) return;
    setBusy(true);
    setError("");
    try {
      await trpc.pr.resolveThread.mutate({
        pr: props.pr,
        id: thread.id,
        resolved: !thread.resolved,
        keys: props.keys,
      });
      props.onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="thread-resolution">
      <button
        disabled={busy || !(thread.resolved ? thread.canReopen : thread.canResolve)}
        onClick={() => void toggle()}
      >
        {thread.resolved ? "Reopen thread" : "Resolve thread"}
      </button>
      <ActivityScope scope={scope} />
    </div>
  );
}
