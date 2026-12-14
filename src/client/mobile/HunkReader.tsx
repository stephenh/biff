import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { FileDiff } from "@pierre/diffs/react";
import type { FileDiffMetadata } from "@pierre/diffs";
import { Link } from "wouter";
import type { AgentSession } from "../../shared/agentSession";
import { matchesHunk, type HunkIdentity } from "../../shared/diffs/hunkIdentity";
import { captureHunkTexts, renderHunkTexts, type HunkText } from "../../shared/diffs/hunkText";
import { importSourceMayHelp } from "../../shared/diffs/importGroups";
import { diffHighlightOptions } from "../../shared/preferences";
import { mobileReviewStops } from "../../shared/progress/hunkProgress";
import type { LocalDiscussion } from "../discussions/LocalDiscussion";
import { importGroups } from "../folds/importFolds";
import { FilePicker } from "../navigation/FilePicker";
import { lineLocation, rowOf } from "../navigation/navigation";
import { useHunkProgress } from "../progress/useHunkProgress";
import { trpc } from "../resources/trpc";
import { ProgressRing } from "../ui/ProgressRing";
import { diffContainer, findDiffLine, rowLineIndex } from "../viewer/diffViewport";
import { parsePatch } from "../viewer/patches";
import { useDiffSources } from "../viewer/useDiffSources";

interface ReaderProps {
  session: AgentSession;
  local: LocalDiscussion;
}

/** Remember the edit, not its position. New snapshots can move a hunk into a different slot. */
export function HunkReader(props: ReaderProps) {
  const [selected, select] = useState<HunkIdentity>();
  const snapshot = props.session.snapshot;
  if (!snapshot.patch.trim()) return <p>No changes in this review.</p>;
  return (
    <SnapshotReader key={snapshot.snapshotId} {...props} selected={selected} select={select} />
  );
}

/**
 * Show every reviewable hunk in the current file. The toolbar acts on the selected hunk.
 *
 * On first open, or if an edit disappears, start at the first unreviewed stop.
 * Previous and next browse every stop so a reader can revisit an approval.
 */
function SnapshotReader(
  props: ReaderProps & { selected?: HunkIdentity; select(unit: HunkIdentity): void },
) {
  const snapshot = props.session.snapshot;
  const id = snapshot.workingCopy.id;
  const head = snapshot.selected.commit_id;
  const [files] = useState(() => parsePatch(snapshot.patch));
  const [pickingFile, setPickingFile] = useState(false);
  const progress = useHunkProgress(
    files,
    { workingCopy: id, id: snapshot.reviewKey || snapshot.selected.change_id },
    head,
  );
  // The reader renders from the patch. Only ambiguous imports need full source.
  const imports = useMemo(() => files.filter(importSourceMayHelp), [files]);
  const sources = useDiffSources({
    files: imports,
    index: 0,
    file: imports[0] ?? files[0],
    load: imports.length
      ? (file) =>
          trpc.workingCopies.contents.mutate({
            id,
            commit: head,
            path: file.name,
            base: snapshot.changes === "all" ? snapshot.base?.commit_id : undefined,
          })
      : undefined,
  });
  const stops = useMemo(
    () =>
      mobileReviewStops(
        progress.hunks,
        files.map((file) => importGroups(file, sources.contentsOf(file))),
        progress.metadata,
      ),
    [files, progress.hunks, progress.metadata, sources.version],
  );
  // Show up to three unchanged lines on each side, sharing context between nearby edits.
  const texts = useMemo(() => {
    const visible = new Set(stops);
    return captureHunkTexts(
      files,
      progress.hunks.filter((hunk) => visible.has(hunk)),
      progress.metadata,
      3,
    );
  }, [files, progress.hunks, progress.metadata, stops]);
  const viewport = useRef<HTMLElement>(null);
  const active = useRef<HTMLElement>(null);
  const touched = useRef<HunkIdentity>(undefined);
  const revealedTop = useRef<number>(undefined);
  const { pending, byPath } = reviewProgress(stops, progress.reviewed);
  const selected = props.selected;
  const current =
    (selected && stops.find((stop) => matchesHunk(selected, stop))) ?? stops[pending[0] ?? 0];

  useLayoutEffect(() => {
    const pane = viewport.current;
    const article = active.current;
    if (!pane || !article) return;
    // Arrows, approvals and the picker reveal the destination. A swipe or tap keeps its place.
    function reveal() {
      article!.scrollIntoView({ block: "start" });
      revealedTop.current = pane!.scrollTop;
    }
    if (current !== touched.current) reveal();
    touched.current = undefined;

    // Pierre fills in the rows after mount. Earlier hunks can push the destination offscreen,
    // including when the reader reappears after a snapshot update in Threads.
    const resize = new ResizeObserver(() => {
      const bounds = pane.getBoundingClientRect();
      const edit = article.getBoundingClientRect();
      if (bounds.height && (edit.bottom <= bounds.top || edit.top >= bounds.bottom)) reveal();
    });
    resize.observe(pane);
    resize.observe(article.parentElement!);
    return () => resize.disconnect();
  }, [current, progress.ready, sources.loads]);

  if (progress.error && !progress.ready)
    return (
      <p role="alert">
        {progress.error} <button onClick={progress.retry}>Retry</button>
      </p>
    );
  // Wait for classification so a late import fold cannot move the approval target.
  if (!progress.ready || sources.loads) return <p role="status">Preparing hunks…</p>;
  if (!stops.length) return <p>No reviewable hunks</p>;

  const position = stops.indexOf(current);
  const reviewed = progress.reviewed(current);
  // Every stop contributes to its file's count, including metadata-only changes.
  const file = byPath.get(current.path)!;
  // Wrap in either direction, excluding the current hunk. I.e. from 4 with 1, 2 and 4
  // pending, back goes to 2 and forward wraps to 1. With only 4 left, both jumps disable.
  const before = pending.filter((index) => index < position);
  const after = pending.filter((index) => index > position);
  const previous = before.at(-1) ?? after.at(-1);
  const next = after[0] ?? before[0];
  const composing = Boolean(props.local.active && !props.local.active.choosing);

  /** Select the visible hunk without changing the scroll position. */
  function selectHere(stop: HunkIdentity) {
    if (stop === current) return;
    touched.current = stop;
    props.select(stop);
  }

  /**
   * Prefer the first heading in the upper third of the pane.
   *
   * Keep the first hunk selected while its label covers the top of the pane.
   */
  function followScroll() {
    const pane = viewport.current;
    if (!pane || composing) return;
    // Near the end of a file, the browser can't always put an arrow's destination at the top.
    if (pane.scrollTop === revealedTop.current) return;
    revealedTop.current = undefined;

    const bounds = pane.getBoundingClientRect();
    // Sample one pixel inside the pane because a fraction of the previous row can remain visible.
    const top = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + 1);
    const first = top?.closest<HTMLElement>("[data-mobile-hunk]");
    if (!first) return;
    let target = first;
    const next = first.nextElementSibling;
    if (
      !top?.closest(".mobile-hunk-label") &&
      next instanceof HTMLElement &&
      next.getBoundingClientRect().top <= bounds.top + bounds.height / 3
    ) {
      target = next;
    }
    selectHere(stops[Number(target.dataset.mobileHunk)]);
  }

  /** Advance optimistically, wrapping to any hunk skipped earlier. Stay on the last approval for undo. */
  function toggle() {
    if (!progress.save(current, !reviewed)) return;
    props.select(reviewed || next === undefined ? current : stops[next]);
  }

  return (
    <>
      <progress
        aria-label="Review progress"
        value={stops.length - pending.length}
        max={stops.length}
      />
      <div className="mobile-position" hidden={composing}>
        <button
          aria-label={`Go to file: ${current.path}, ${file.reviewed} of ${file.total} hunks reviewed`}
          aria-haspopup="dialog"
          onClick={() => setPickingFile(true)}
        >
          <ProgressRing fraction={file.reviewed / file.total} />
          <span>
            {file.reviewed}/{file.total}
          </span>
          <strong>{current.path.split("/").at(-1)}</strong> ▾
        </button>
        <span aria-live="polite">
          Hunk {position + 1} of {stops.length}
        </span>
      </div>
      {pickingFile && (
        <MobileFilePicker
          files={files}
          byPath={byPath}
          current={current}
          select={props.select}
          onClose={() => setPickingFile(false)}
        />
      )}
      {!composing && current.path.includes("/") && (
        <div className="mobile-path">{current.path}</div>
      )}
      <section
        className="mobile-edit"
        key={current.path}
        aria-label="File hunks"
        ref={viewport}
        onScroll={followScroll}
      >
        <div>
          {stops.map((stop, i) => {
            if (stop.path !== current.path) return null;
            const selected = stop === current;
            const approved = progress.reviewed(stop);
            return (
              <article
                key={i}
                data-mobile-hunk={i}
                data-reviewed={approved || undefined}
                ref={selected ? active : null}
                aria-current={selected ? "step" : undefined}
                onClick={() => selectHere(stop)}
              >
                <button className="mobile-hunk-label" aria-pressed={selected} disabled={composing}>
                  <span>Hunk {i + 1}</span>
                  <span className="mobile-hunk-status">
                    <svg
                      aria-hidden="true"
                      width="16"
                      height="16"
                      viewBox="0 0 16 16"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                    >
                      <circle cx="8" cy="8" r="7" />
                      {approved && <path d="m4.5 8 2.3 2.4 4.7-5" />}
                    </svg>
                    {approved ? "Reviewed" : "Unreviewed"}
                  </span>
                </button>
                {stop.kind === "metadata" ? (
                  <pre>{texts.get(stop)?.diffText || "File metadata changed"}</pre>
                ) : (
                  <HunkDiff path={stop.path} text={texts.get(stop)!} local={props.local} />
                )}
              </article>
            );
          })}
        </div>
        {!composing && <p className="mobile-hint">Tap a line to comment</p>}
        <Link className="mobile-desktop" href={`/workspaces/${id}?review=${props.session.id}`}>
          Open full diff
        </Link>
      </section>
      {!composing && (
        <nav className="mobile-controls" aria-label="Hunk navigation">
          <button
            aria-label="Previous unreviewed hunk"
            disabled={previous === undefined}
            onClick={() => previous !== undefined && props.select(stops[previous])}
          >
            «
          </button>
          <button
            aria-label="Previous hunk"
            disabled={!position}
            onClick={() => props.select(stops[position - 1])}
          >
            ‹
          </button>
          <button
            aria-label={reviewed ? "Undo hunk approval" : "Approve hunk"}
            className={reviewed ? "mobile-approval" : "mobile-approval primary"}
            onClick={toggle}
          >
            {reviewed ? "Undo" : "Approve"}
          </button>
          <button
            aria-label="Next hunk"
            disabled={position === stops.length - 1}
            onClick={() => props.select(stops[position + 1])}
          >
            ›
          </button>
          <button
            aria-label="Next unreviewed hunk"
            disabled={next === undefined}
            onClick={() => next !== undefined && props.select(stops[next])}
          >
            »
          </button>
        </nav>
      )}
    </>
  );
}

interface FileProgress {
  total: number;
  reviewed: number;
  target: HunkIdentity;
}

/** Count stops for both file indicators and keep pending positions in review order for the arrows. */
function reviewProgress(stops: HunkIdentity[], reviewed: (stop: HunkIdentity) => boolean) {
  const byPath = new Map<string, FileProgress>();
  const pending: number[] = [];
  for (const [index, stop] of stops.entries()) {
    // A completed file reopens at its first hunk. Before counting this stop, equal counts mean
    // the reviewer approved every earlier stop. I.e. at 2/2, an unreviewed third stop becomes the target.
    const entry = byPath.get(stop.path) ?? { total: 0, reviewed: 0, target: stop };
    if (reviewed(stop)) entry.reviewed++;
    else {
      pending.push(index);
      if (entry.reviewed === entry.total) entry.target = stop;
    }
    entry.total++;
    byPath.set(stop.path, entry);
  }
  return { byPath, pending };
}

/** Show only files with reviewable stops, excluding files with just folded imports. */
function MobileFilePicker(props: {
  files: FileDiffMetadata[];
  byPath: Map<string, FileProgress>;
  current: HunkIdentity;
  select(stop: HunkIdentity): void;
  onClose(): void;
}) {
  const files = props.files.filter((file) => props.byPath.has(file.name));
  const entries = files.map((file) => props.byPath.get(file.name)!);
  return (
    <FilePicker
      touch
      files={files}
      index={files.findIndex((file) => file.name === props.current.path)}
      hunkProgress={entries}
      onSelect={(index) => props.select(entries[index].target)}
      onClose={props.onClose}
    />
  );
}

/**
 * Render only this edit, retaining its original old and new line numbers for comments.
 *
 * The renderer puts both the code and the gutter in a shadow root.
 */
function HunkDiff(props: { path: string; text: HunkText; local: LocalDiscussion }) {
  const file = useMemo(
    () => parsePatch(renderHunkTexts(props.path, [props.text]))[0],
    [props.path, props.text],
  );
  const local = props.local;
  const diff = useRef<HTMLDivElement>(null);
  const line =
    local.active?.choosing ||
    local.needsLine ||
    local.locating ||
    (local.thread && local.outdated(local.thread))
      ? undefined
      : local.line;
  useLayoutEffect(() => {
    const element = diff.current;
    if (!element || line?.path !== props.path || rowOf(file, line) === undefined) return;
    const pane = element.closest(".mobile-edit");
    if (!pane) return;

    // Recheck after keyboard and composer resizes. Manual scrolling still works between resizes.
    const observer = new ResizeObserver(() => {
      const row = findDiffLine(diffContainer(element)?.shadowRoot, file, line);
      if (!row || !pane.clientHeight) return;
      row.setAttribute("data-biff-pinned", "");
      row.scrollIntoView({ block: "center" });
    });
    observer.observe(pane);
    observer.observe(element);
    return () => {
      observer.disconnect();
      diffContainer(element)
        ?.shadowRoot?.querySelector("[data-biff-pinned]")
        ?.removeAttribute("data-biff-pinned");
    };
  }, [file, line?.path, line?.line, line?.side, props.path]);
  const threads = local.threads.filter(
    (thread) => thread.location.path === props.path && rowOf(file, thread.location) !== undefined,
  );
  return (
    <>
      <div
        className="mobile-diff"
        ref={diff}
        onClick={(event) => {
          // A tap while typing must not move the draft to a different line.
          if (local.active && !local.active.choosing) return;
          if (window.getSelection()?.isCollapsed === false) return;
          const origin = event.nativeEvent.composedPath()[0];
          const row = origin instanceof Element && origin.closest<HTMLElement>("[data-line-index]");
          const line = row && lineLocation(file, rowLineIndex(row));
          if (line) local.open({ line });
        }}
      >
        <FileDiff
          fileDiff={file}
          options={{
            ...diffHighlightOptions,
            themeType: "dark",
            diffStyle: "unified",
            diffIndicators: "none",
            disableFileHeader: true,
            overflow: "wrap",
            hunkSeparators: "simple",
            unsafeCSS: `
              pre { --diffs-bg: #000; }
              [data-line-index] { cursor: pointer }
              [data-line-type^="change-"] {
                background-image: var(--mobile-change-shade, none);
              }
              [data-line]:not([data-biff-pinned]) {
                opacity: var(--mobile-change-opacity, 1);
                box-shadow: var(--mobile-change-stripe, none);
              }
              [data-biff-pinned] { box-shadow: inset 0 0 0 2px #a7e6bf; }
            `,
          }}
        />
      </div>
      <div className="mobile-threads">
        {threads.map((thread) => (
          <button
            key={thread.id}
            disabled={Boolean(local.active)}
            onClick={() => local.open({ line: thread.location, threadId: thread.id })}
          >
            <span>
              Line {thread.location.line} · {thread.resolved ? "Resolved" : "Open"}
            </span>
            <strong>{thread.comments.at(-1)?.body}</strong>
          </button>
        ))}
      </div>
    </>
  );
}
