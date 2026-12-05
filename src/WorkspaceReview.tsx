import type { ReactNode } from "react";
import { useLocation, useSearch } from "wouter";
import type { LocalReview, Revision } from "../shared/types";
import type { WorkspaceReviewRef } from "../server/trpc/refs";
import { useResource } from "./api";
import { trpc } from "./trpc";
import { Viewer, type ViewerProps } from "./Viewer";
import { LocalReviewOptions } from "./LocalReviewOptions";
import { useDocumentTitle } from "./useDocumentTitle";
import {
  LocalDiscussionButton,
  LocalDiscussionPanel,
  LocalThreadComposer,
  useLocalDiscussion,
} from "./LocalDiscussion";
import { ActiveTime } from "./ActiveTime";
import { ReviewPage } from "./ReviewPage";

/** Local review URLs carry the workspace and revision, including mutable @ and @-. */
export function WorkingCopyReview(props: { id: string }) {
  const search = useSearch();
  const revision = new URLSearchParams(search).get("rev") || "all";
  const resource = useResource<LocalReview>({
    key: `workspaces/${props.id}/review?${search}`,
    label: "Load review",
    load: (signal) =>
      trpc.workspaces.review.query(workspaceReviewQuery(props.id, search), { signal }),
  });
  return (
    <WorkspaceReviewView
      id={props.id}
      revision={revision}
      data={resource.data}
      loading={resource.loading}
      error={resource.error}
    />
  );
}

/** One workspace view owns navigation, source loading, and progress, with optional collaboration controls. */
export function WorkspaceReviewView(props: {
  id: string;
  revision: string;
  data?: LocalReview;
  loading?: boolean;
  error?: string;
  controls?: ReactNode;
  children?: ReactNode;
  viewer?: Pick<
    ViewerProps,
    | "inlineThreads"
    | "commentThreads"
    | "commentContent"
    | "activeCommentId"
    | "onResolveComment"
    | "commentScopes"
    | "onReadComment"
    | "onOpenComments"
    | "onOpenFollowUpThread"
    | "followUpThreadsReady"
  >;
}) {
  const [, navigate] = useLocation();
  const data = props.data;
  const revision = props.revision;
  // Progress belongs to the logical review, or to the change itself before it has one.
  const review: WorkspaceReviewRef | undefined = data && {
    workspace: props.id,
    id: data.progressScope || data.selected.change_id,
  };
  // Discussions, active time, and symbols need a logical review.
  const logical = data?.identity ? review : undefined;
  const local = useLocalDiscussion(props.viewer ? undefined : logical, {
    commitId: data?.selected.commit_id,
    baseCommitId: data?.base?.commit_id,
  });

  useDocumentTitle(
    data ? data.bookmark || `${revision} · ${data.selected.change_id.slice(0, 8)}` : "Working copy",
  );

  return (
    <ReviewPage
      title={<WorkspaceReviewTitle id={props.id} revision={revision} data={data} />}
      status={data && logical && <ActiveTime review={logical} head={data.selected.commit_id} />}
      actions={
        <>
          {props.controls}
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
          reconciliation={data.reconciliation}
          comparisonBase={data.base?.commit_id}
          historical={Boolean(logical && data.changes === "all" && !data.baseOverride)}
          reviewStateReady={
            !data.reconciliation || !data.identity || Boolean(props.viewer) || local.ready
          }
          key={`${props.id}:${data.selected.commit_id}:${data.base?.commit_id}:${data.changes}`}
          inlineThreads={local.threads}
          commentThreads={local.allThreads}
          commentContent={local.activeThreadId && <LocalThreadComposer local={local} />}
          activeCommentId={local.activeThreadId}
          onReadComment={local.markRead}
          onResolveComment={local.resolveThread}
          commentScopes={[local.scope]}
          onOpenComments={data.identity ? local.open : undefined}
          onOpenFollowUpThread={(id) => {
            if (id.startsWith("local:")) local.openFollowUp(id);
            else if (data.identity?.pr)
              navigate(`/pr/${data.identity.pr}?followUp=${encodeURIComponent(id)}`);
          }}
          {...props.viewer}
          review={review}
          progressHead={data.selected.commit_id}
          patch={data.patch}
          source={`${data.workspace.name} · ${data.tip ? data.bookmark || "@" : revision} · ${data.selected.description.trim() || "(no description)"}`}
          loadDiffFiles={(file) =>
            trpc.workspaces.contents.mutate({
              id: props.id,
              commit: data.selected.commit_id,
              base: data.changes === "all" ? data.base?.commit_id : undefined,
              path: file.name,
            })
          }
        />
      )}
      <LocalDiscussionPanel local={local} />
      {props.children}
    </ReviewPage>
  );
}

/**
 * Choose a bookmark and its changes, or a single revision, and show what the diff compares.
 *
 * A bookmark review offers All changes or one of its commits. Without a bookmark, the title picks
 * any recent revision, including the mutable @ and @-.
 */
function WorkspaceReviewTitle(props: { id: string; revision: string; data?: LocalReview }) {
  const [, navigate] = useLocation();
  const data = props.data;
  const revision = props.revision;

  /** Keep the review range when inspecting an individual commit. */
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
            aria-label={data.workspace.vcs === "git" ? "Branch" : "Bookmark"}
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
            aria-label={data?.workspace.vcs === "git" ? "Git revision" : "JJ revision"}
            value={revision}
            onChange={(event) =>
              navigate(`/workspaces/${props.id}?rev=${encodeURIComponent(event.target.value)}`)
            }
          >
            <option value="@">
              @ · {data?.workspace.vcs === "git" ? "working tree" : "working commit"}
            </option>
            <option value="@-">
              @- · {data?.workspace.vcs === "git" ? "HEAD" : "previous commit"}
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
        <span className="muted">{data?.workspace.name || "Working copy"}</span>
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
function PatchViewer(props: ViewerProps & { patch: string; source: string }) {
  if (!props.patch.trim())
    return (
      <div className="empty-state">
        <h2>No changes</h2>
        <p>This revision has an empty diff. Choose another revision or refresh after editing.</p>
      </div>
    );
  return <Viewer {...props} whitespaceHidden />;
}

/**
 * Read a local review's options from its page URL.
 *
 * I.e. `?bookmark=` asks for the default bookmark explicitly, while an empty `rev` or `changes` means none.
 */
function workspaceReviewQuery(id: string, search: string) {
  const params = new URLSearchParams(search);
  return {
    id,
    rev: params.get("rev") || undefined,
    bookmark: params.get("bookmark") ?? undefined,
    changes: params.get("changes") || undefined,
    follow: params.get("follow") === "1",
  };
}
