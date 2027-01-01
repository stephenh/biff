import { useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useSearch } from "wouter";
import type { LocalSnapshot, Revision } from "../../shared/workingCopies/workingCopies";
import type { WorkingCopyReviewRef } from "../../shared/reviews/reviews";
import { useResource } from "../resources/resource";
import { backgroundWrite } from "../resources/backgroundWrite";
import { trpc } from "../resources/trpc";
import { Viewer, type ViewerProps } from "../viewer/Viewer";
import type { EditAnchor } from "../viewer/lineAnchor";
import { LocalReviewOptions } from "./LocalReviewOptions";
import { useFileEdits } from "./useFileEdits";
import { useDocumentTitle } from "../ui/reactHooks";
import {
  LocalDiscussionButton,
  LocalDiscussionPanel,
  BiffThreadComposer,
  useLocalDiscussion,
} from "../discussions/LocalDiscussion";
import { ActiveTime } from "../progress/ActiveTime";
import { ReviewPage } from "../app/ReviewPage";

/** Local review URLs carry the working copy and revision, including mutable @ and @-. */
export function WorkingCopyReview(props: { id: string }) {
  const search = useSearch();
  const revision = new URLSearchParams(search).get("rev") || "all";
  const resource = useResource<LocalSnapshot>({
    key: `workingCopies/${props.id}/review?${search}`,
    label: "Load review",
    load: (signal) =>
      trpc.workingCopies.openDiff.query(workingCopyReviewQuery(props.id, search), { signal }),
  });
  return (
    <WorkingCopyReviewView
      id={props.id}
      revision={revision}
      data={resource.data}
      loading={resource.loading}
      error={resource.error}
      onEdited={resource.refreshQuiet}
    />
  );
}

/** One working-copy view owns navigation, source loading, and progress, with optional collaboration controls. */
export function WorkingCopyReviewView(props: {
  id: string;
  revision: string;
  data?: LocalSnapshot;
  loading?: boolean;
  error?: string;
  /** Reload the diff after the reader edits a file in it; without it, the diff is read-only. */
  onEdited?: () => void;
  controls?: ReactNode;
  children?: ReactNode;
  /** The review whose local discussion to show, such as an agent session's review of a single commit. */
  discussion?: WorkingCopyReviewRef;
}) {
  const [, navigate] = useLocation();
  // The viewer owns File comments. Replacing it while the dialog is open would drop the reply box.
  const [pinned, setPinned] = useState<LocalSnapshot>();
  const data = pinned ?? props.data;
  const revision = props.revision;
  // Progress belongs to the logical review, or to the change itself before it has one.
  const review: WorkingCopyReviewRef | undefined = data && {
    workingCopy: props.id,
    id: data.reviewKey || data.selected.change_id,
  };
  const fileEdits = useFileEdits(props.id, props.onEdited);
  // A save remounts the viewer, but the review that owns the edit survives.
  const editAnchor = useRef<EditAnchor>(undefined);
  // Discussions, active time, and symbols need a logical review.
  const logical = data?.identity ? review : undefined;
  // A working copy's review has no PR conversation to name the reader's GitHub login.
  const local = useLocalDiscussion(
    props.discussion ?? logical,
    {
      commitId: data?.selected.commit_id,
      baseCommitId: data?.base?.commit_id,
      session: props.discussion ? data : undefined,
    },
    undefined,
  );

  useDocumentTitle(
    data ? data.bookmark || `${revision} · ${data.selected.change_id.slice(0, 8)}` : "Working copy",
  );

  return (
    <ReviewPage
      title={<WorkingCopyReviewTitle id={props.id} revision={revision} data={props.data} />}
      activeTime={data && logical && <ActiveTime review={logical} head={data.selected.commit_id} />}
      actions={
        <>
          {props.controls}
          {data && !data.isWorkingCopy && props.onEdited && (
            <Link href={`/workspaces/${props.id}?rev=@`}>View working copy (@)</Link>
          )}
          <LocalDiscussionButton local={local} />
          {data?.identity && logical && (
            <LocalReviewOptions key={data.identity.id} snapshot={data} review={logical} />
          )}
        </>
      }
      loaded={Boolean(data)}
      loading={Boolean(props.loading)}
      error={props.error}
    >
      {props.error?.includes("The working copy is stale") && props.onEdited && (
        <UpdateStaleWorkspace id={props.id} retry={props.onEdited} />
      )}
      {data && (
        <PatchViewer
          symbolSource={
            logical
              ? {
                  review: logical,
                  head: data.selected.commit_id,
                  base: data.changes === "all" ? data.base?.commit_id : undefined,
                }
              : undefined
          }
          comparisonBase={data.base?.commit_id}
          historical={Boolean(logical && data.changes === "all" && !data.baseOverride)}
          reviewStateReady={!data.identity || local.ready}
          key={`${props.id}:${data.selected.commit_id}:${data.base?.commit_id}:${data.changes}`}
          comments={{
            inlineThreads: local.threads,
            threads: local.allThreads,
            content: local.activeThreadId && <BiffThreadComposer local={local} />,
            activeId: local.activeThreadId,
            choosingLine: local.active?.choosing,
            onFileCommentsChange: (open) => {
              if (props.discussion) setPinned(open ? data : undefined);
            },
            onRead: local.markRead,
            onResolve: local.resolveThread,
            activityKeys: [local.activityKey],
            onOpen: local.review ? local.open : undefined,
            onOpenFollowUpThread: (id) => {
              if (id.startsWith("local:")) local.openFollowUp(id);
              else if (data.identity?.pr)
                navigate(`/pr/${data.identity.pr}?followUp=${encodeURIComponent(id)}`);
            },
          }}
          review={review}
          progressHead={data.selected.commit_id}
          beginFileEdit={props.onEdited && fileEdits.begin}
          liveEditAnchor={props.onEdited && data.isWorkingCopy ? editAnchor : undefined}
          patch={data.patch}
          loadDiffFiles={(file) =>
            trpc.workingCopies.contents.mutate({
              id: props.id,
              commit: data.selected.commit_id,
              base: data.changes === "all" ? data.base?.commit_id : undefined,
              path: file.name,
            })
          }
        />
      )}
      <LocalDiscussionPanel local={local} />
      {fileEdits.notice}
      {props.children}
    </ReviewPage>
  );
}

/** JJ can change files on disk, so a failed read alone must never trigger an update. */
function UpdateStaleWorkspace(props: { id: string; retry(): void }) {
  const [updating, setUpdating] = useState(false);

  function update() {
    if (
      !window.confirm("Run jj workspace update-stale? This can change files in the working copy.")
    )
      return;
    const id = `update-workspace:${props.id}`;
    backgroundWrite({
      id,
      activityKey: id,
      label: "Update stale JJ workspace",
      send: async () => {
        setUpdating(true);
        try {
          await trpc.workingCopies.updateStale.mutate({ id: props.id });
          props.retry();
        } finally {
          setUpdating(false);
        }
      },
    });
  }

  return (
    <button type="button" className="update-workspace" disabled={updating} onClick={update}>
      {updating ? "Updating workspace…" : "Update workspace and retry"}
    </button>
  );
}

/**
 * Choose a bookmark and its changes, or a single revision, and show what the diff compares.
 *
 * A bookmark review offers All changes or one of its commits. Without a bookmark, the title picks
 * any recent revision, including the mutable @ and @-.
 */
function WorkingCopyReviewTitle(props: { id: string; revision: string; data?: LocalSnapshot }) {
  const [, navigate] = useLocation();
  const data = props.data;
  const revision = props.revision;

  /**
   * Open the bookmark with another range of commits, such as one commit.
   *
   * The review stays the same.
   */
  function selectRange(bookmark: string, changes = "all") {
    const query = new URLSearchParams({ bookmark, changes });
    // Keep descendant commits selectable when changing the base or commit of an inferred range.
    if (data?.followWorkingCopy && bookmark === data.bookmark) query.set("follow", "1");
    navigate(`/workspaces/${props.id}?${query}`);
  }

  return (
    <>
      <strong>
        {data?.tip ? (
          <select
            className="review-title-select"
            aria-label={data.workingCopy.vcs === "git" ? "Branch" : "Bookmark"}
            value={data.bookmark || ""}
            onChange={(event) => selectRange(event.target.value)}
          >
            <option value="">@</option>
            {data.bookmarks?.map((name) => (
              <option key={name}>{name}</option>
            ))}
          </select>
        ) : (
          <select
            className="review-title-select"
            aria-label={data?.workingCopy.vcs === "git" ? "Git revision" : "JJ revision"}
            value={revision}
            onChange={(event) =>
              navigate(`/workspaces/${props.id}?rev=${encodeURIComponent(event.target.value)}`)
            }
          >
            <option value="@">
              @ · {data?.workingCopy.vcs === "git" ? "working tree" : "working commit"}
            </option>
            <option value="@-">
              @- · {data?.workingCopy.vcs === "git" ? "HEAD" : "previous commit"}
            </option>
            <RevisionOptions revisions={data?.revisions ?? []} />
            {revision !== "@" &&
              revision !== "@-" &&
              !data?.revisions.some((entry) => entry.change_id === revision) && (
                <option value={revision}>{revision}</option>
              )}
          </select>
        )}
      </strong>
      <div className="review-metadata">
        <span className="muted">{data?.workingCopy.name || "Working copy"}</span>
        {data?.tip && (
          <select
            className="review-range-select"
            aria-label="Changes"
            title="Choose all changes or an individual commit"
            value={data.changes}
            onChange={(event) => {
              // The new viewer resumes at its first unreviewed hunk; release the select so review shortcuts reach it.
              event.currentTarget.blur();
              selectRange(data.bookmark || "", event.target.value);
            }}
          >
            <option value="all">All changes</option>
            <RevisionOptions revisions={data.revisions} />
          </select>
        )}
        {(data?.tip || revision === "all") && (
          <span className="muted" title={data?.base?.commit_id}>
            Base: {data?.baseLabel || "automatic"}
          </span>
        )}
        {data && (
          <span
            className="muted"
            title={
              data.workingTree ? "Live files checked by modification time" : data.selected.commit_id
            }
          >
            {data.workingTree ? "Working tree" : data.selected.commit_id.slice(0, 8)}
          </span>
        )}
      </div>
    </>
  );
}

/** List revisions by short change ID and the first line of their description. */
function RevisionOptions(props: { revisions: Revision[] }) {
  return props.revisions.map((entry) => (
    <option key={entry.commit_id} value={entry.change_id}>
      {entry.change_id.slice(0, 8)} ·{" "}
      {entry.description.trim().split("\n")[0] || "(no description)"}
    </option>
  ));
}

/** Empty working commits are normal and should not be reported as invalid patches. */
function PatchViewer(props: ViewerProps) {
  if (!props.patch.trim())
    return (
      <div className="empty-state">
        <h2>No changes</h2>
        <p>This revision has an empty diff. Choose another revision or refresh after editing.</p>
      </div>
    );
  return <Viewer {...props} />;
}

/**
 * Read a local review's options from its page URL.
 *
 * I.e. `?bookmark=` asks for the default bookmark explicitly, while an empty `rev` or `changes` means none.
 */
function workingCopyReviewQuery(id: string, search: string) {
  const params = new URLSearchParams(search);
  return {
    id,
    rev: params.get("rev") || undefined,
    bookmark: params.get("bookmark") ?? undefined,
    changes: params.get("changes") || undefined,
    follow: params.get("follow") === "1",
  };
}
