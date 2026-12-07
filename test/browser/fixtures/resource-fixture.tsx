import { useState } from "react";
import { createRoot } from "react-dom/client";
import { latestVersion, useResource } from "../../../src/client/resources/resource";
import { notifyResource, useResourceEvents } from "../../../src/client/resources/resourceEvents";

interface Snapshot {
  version?: number;
  label: string;
}

/** Exercise actual resource hooks without a feature's extra state hiding reconciliation failures. */
function ResourceFixture() {
  const [source, setSource] = useState("first");
  const [saving, setSaving] = useState(false);
  const versioned = new URLSearchParams(window.location.search).has("versioned");
  const endpoint = `/api/resource-fixture/${source}`;
  const resource = useResource<Snapshot>(
    { key: endpoint, label: "Load fixture", load: (signal) => readJson(endpoint, { signal }) },
    { reconcile: versioned ? latestVersion : undefined },
  );
  useResourceEvents(resource.refreshQuiet, "resource-fixture");

  /** Capture this resource's setter before the request, just as a background mutation does. */
  async function save() {
    setSaving(true);
    try {
      resource.setData(await readJson(endpoint, { method: "POST" }));
    } finally {
      setSaving(false);
    }
  }

  return (
    <main>
      <output aria-label="Resource data">{resource.data?.label ?? "Loading"}</output>
      <output aria-label="Resource error">{resource.error}</output>
      <output aria-label="Resource loading">{String(resource.loading)}</output>
      <output aria-label="Mutation pending">{String(saving)}</output>
      <button onClick={resource.refresh}>Refresh</button>
      <button onClick={() => void save()}>Save</button>
      <button onClick={() => resource.setData({ version: 4, label: "Stream snapshot" })}>
        Stream update
      </button>
      <button onClick={() => setSource("second")}>Switch resource</button>
      <button onClick={() => notifyResource("resource-fixture")}>Invalidate resource</button>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<ResourceFixture />);

/** The spec answers `/api/resource-fixture/*` with plain JSON, standing in for a procedure. */
async function readJson(url: string, init: RequestInit): Promise<Snapshot> {
  const response = await fetch(url, init);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status})`);
  return body;
}
