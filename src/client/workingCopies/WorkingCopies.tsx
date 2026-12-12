import { useEffect, useState } from "react";
import { Link } from "wouter";
import type { WorkingCopy } from "../../shared/workingCopies/workingCopies";
import { useResource } from "../resources/resource";
import { activityKeys } from "../resources/activityKeys";
import { backgroundWrite } from "../resources/backgroundWrite";
import { trpc } from "../resources/trpc";

/** Persistent entry points to stable local repository directories. */
export function WorkingCopies() {
  const resource = useResource<WorkingCopy[]>({
    key: "working-copies",
    label: "Load working copies",
    load: () => trpc.workingCopies.list.query(),
  });
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const reviews = useResource({
    key: "agent-reviews",
    label: "Load agent reviews",
    load: (signal) => trpc.agentSessions.dashboard.query(undefined, { signal }),
  });

  const copies = new Map(resource.data?.map((copy) => [copy.id, copy.name]));
  const sessions = reviews.data?.filter((review) => copies.has(review.workingCopy));

  // Switching back from OpenCode can bring new working copies, reviews and replies.
  useEffect(() => {
    function resume() {
      if (document.visibilityState === "visible") {
        resource.refresh();
        reviews.refresh();
      }
    }
    document.addEventListener("visibilitychange", resume);
    return () => document.removeEventListener("visibilitychange", resume);
  }, [resource.refresh, reviews.refresh]);

  /** Keep the path in the form until the server registers it; Activity retries a failure. */
  function add(discover: boolean) {
    const requested = path;
    backgroundWrite({
      id: activityKeys.workingCopies(),
      activityKey: activityKeys.workingCopies(),
      label: "Update working copies",
      send: async () => {
        setBusy(true);
        try {
          await (discover ? trpc.workingCopies.discover : trpc.workingCopies.add).mutate({
            path: requested,
          });
          setPath("");
          resource.refresh();
        } finally {
          setBusy(false);
        }
      },
    });
  }

  /** Remove the card now; a failure reloads the list, which shows it again. */
  function forget(entry: WorkingCopy) {
    resource.mutate(
      `Forget working copy · ${entry.path}`,
      (current) => current?.filter((item) => item.id !== entry.id),
      () => trpc.workingCopies.remove.mutate({ id: entry.id }),
    );
  }

  return (
    <main className="dashboard working-copies">
      <div className="page-heading">
        <h1>Working Copies</h1>
        <button
          onClick={() => {
            resource.refresh();
            reviews.refresh();
          }}
        >
          Refresh
        </button>
      </div>
      {reviews.loading && !reviews.data && <p role="status">Loading agent reviews…</p>}
      {reviews.error && <p role="alert">Couldn’t load agent reviews. Open Activity to retry.</p>}
      {sessions && sessions.length > 0 && (
        <section className="agent-reviews" aria-label="Agent reviews">
          <h2>Agent reviews</h2>
          {sessions.map((review) => (
            <Link key={review.id} href={`/workspaces/${review.workingCopy}?review=${review.id}`}>
              <span>{copies.get(review.workingCopy)}</span>
              <time dateTime={review.updatedAt}>
                {new Date(review.updatedAt).toLocaleString(undefined, {
                  month: "short",
                  day: "numeric",
                  hour: "numeric",
                  minute: "2-digit",
                })}
              </time>
              <strong>{review.title}</strong>
              <span>
                {review.total
                  ? `${review.reviewed} of ${review.total} hunks reviewed`
                  : "No reviewable hunks"}
              </span>
              {review.unread > 0 && (
                <b>
                  {review.unread} unread {review.unread === 1 ? "reply" : "replies"}
                </b>
              )}
              {review.total > 0 && (
                <progress aria-label="Hunks reviewed" value={review.reviewed} max={review.total} />
              )}
            </Link>
          ))}
        </section>
      )}
      <div className="registration">
        <form
          className="register-form"
          onSubmit={(event) => {
            event.preventDefault();
            add(false);
          }}
        >
          <input
            aria-label="Working copy path"
            placeholder="~/homebound/graphql-service"
            value={path}
            onChange={(event) => setPath(event.target.value)}
          />
          <button className="primary" disabled={busy || !path.trim()}>
            Add working copy
          </button>
          <button type="button" disabled={busy || !path.trim()} onClick={() => add(true)}>
            Discover in folder
          </button>
        </form>
        <p className="muted">
          Run <code>biff</code> from a JJ or Git working copy to register and open it. Or discover
          repositories inside a folder such as <code>~/homebound</code>.
        </p>
      </div>
      {resource.loading && !resource.data && (
        <p className="muted" aria-busy="true">
          Loading working copies…
        </p>
      )}
      <div className="working-copy-grid">
        {resource.data?.map((entry) => (
          <WorkingCopyCard key={entry.id} entry={entry} onForget={() => forget(entry)} />
        ))}
      </div>
      {resource.data?.length === 0 && <p className="empty-state">Add your first working copy.</p>}
    </main>
  );
}

/** One registered repository and its entry points. */
function WorkingCopyCard(props: { entry: WorkingCopy; onForget(): void }) {
  const entry = props.entry;

  return (
    <article className="working-copy-card">
      <Link href={`/workspaces/${entry.id}`} className="card-title">
        {entry.name}
      </Link>
      <p className="muted">{entry.path}</p>
      <div className="card-actions">
        <Link href={`/workspaces/${entry.id}`}>All changes</Link>
        <button className="text-button" onClick={props.onForget}>
          Forget
        </button>
      </div>
    </article>
  );
}
