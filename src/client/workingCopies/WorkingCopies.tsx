import { useState } from "react";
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
    <main className="dashboard">
      <div className="page-heading">
        <div>
          <h1>Working Copies</h1>
          <p>Your repositories. Pick up where the code is.</p>
        </div>
        <button onClick={resource.refresh}>Refresh</button>
      </div>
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
      {resource.data?.length === 0 && (
        <p className="empty-state">Add your first working copy above.</p>
      )}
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
