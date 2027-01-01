import { useLayoutEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { FileDiff } from "@pierre/diffs/react";
import type { FileDiffContentsLoader } from "@pierre/diffs";
import { Link } from "wouter";
import type { ReviewRef } from "../../shared/reviews/reviews";
import { matchesHunk, type HunkIdentity } from "../../shared/diffs/hunkIdentity";
import { captureHunkTexts, renderHunkTexts, type HunkText } from "../../shared/diffs/hunkText";
import { importSourceMayHelp } from "../../shared/diffs/importGroups";
import { diffHighlightOptions } from "../../shared/preferences";
import { reviewableUnits } from "../../shared/reviews/logicalHunks";
import type { LocalDiscussion } from "../reviews/LocalDiscussion";
import type { LineThread } from "../reviews/lineComments";
import { ThreadLabel } from "../reviews/ThreadLabel";
import { importGroups } from "../folds/importFolds";
import { FilePicker } from "../navigation/FilePicker";
import { lineLocation, rowOf } from "../navigation/navigation";
import { useLogicalHunks } from "../reviews/useLogicalHunks";
import { ProgressRing } from "../ui/ProgressRing";
import { diffContainer, findDiffLine, rowLineIndex } from "../viewer/diffViewport";
import { parsePatch } from "../viewer/patches";
import { useDiffSources } from "../viewer/useDiffSources";
import { metadataByPath } from "../viewer/viewerProgress";

export interface MobileDiff {
  review: ReviewRef;
  head: string;
  snapshotId?: string;
  patch: string;
  /** The patch's import lines, when the server already classified them; see `PullRequestDiff.importLines`. */
  importLines?: Record<string, string[]>;
  desktop: string;
  load: FileDiffContentsLoader;
}

export type MobileComments = Pick<LocalDiscussion, "open" | "active" | "line" | "chooseLine"> & {
  threads: LineThread[];
  allThreads: LineThread[];
};

interface ReaderProps {
  diff: MobileDiff;
  comments: MobileComments;
}

/** Remember the edit, not its position. New snapshots can move a hunk into a different slot. */
export function HunkReader(props: ReaderProps) {
  const [selected, select] = useState<HunkIdentity>();
  if (!props.diff.patch.trim()) return <p>No changes in this review.</p>;
  return (
    <SnapshotReader key={props.diff.snapshotId} {...props} selected={selected} select={select} />
  );
}

/**
 * Show every reviewable hunk in the current file. The toolbar acts on the selected hunk.
 *
 * On first open, or if an edit disappears, start at the first unreviewed change.
 * Previous and next include approved changes so the reader can revisit them.
 */
function SnapshotReader(
  props: ReaderProps & { selected?: HunkIdentity; select(unit: HunkIdentity): void },
) {
  const diff = props.diff;
  const [files] = useState(() => parsePatch(diff.patch, diff.importLines));
  const [pickingFile, setPickingFile] = useState(false);
  const progress = useLogicalHunks(files, diff.review, diff.head);
  // The reader renders from the patch. Only ambiguous imports need full source.
  const imports = useMemo(() => files.filter(importSourceMayHelp), [files]);
  const sources = useDiffSources({
    files: imports,
    index: 0,
    file: imports[0] ?? files[0],
    load: imports.length ? diff.load : undefined,
  });
  const units = useMemo(
    () =>
      reviewableUnits(
        progress.hunks,
        files.map((file) => importGroups(file, sources.contentsOf(file))),
        progress.metadata,
      ),
    [files, progress.hunks, progress.metadata, sources.version],
  );
  // Show up to three unchanged lines on each side, sharing context between nearby edits.
  const { texts, byFile } = useMemo(() => {
    const visible = new Set(units);
    const hunks = progress.hunks.filter((hunk) => visible.has(hunk));
    const byFile = files.map(() => new Set<HunkIdentity>());
    for (const hunk of hunks) byFile[hunk.fileIndex].add(hunk);
    // Entries at the same path share metadata, while `units` counts each approval once.
    const metadata = metadataByPath(progress.metadata.filter((unit) => visible.has(unit)));
    for (const [index, file] of files.entries()) {
      for (const unit of metadata.get(file.name) ?? []) byFile[index].add(unit);
    }
    return { texts: captureHunkTexts(files, hunks, progress.metadata, 3), byFile };
  }, [files, progress.hunks, progress.metadata, units]);
  const viewport = useRef<HTMLElement>(null);
  const active = useRef<HTMLElement>(null);
  const touched = useRef<HunkIdentity>(undefined);
  const revealedTop = useRef<number>(undefined);
  const [preferredIndex, setPreferredIndex] = useState(0);
  const { pending, entries } = reviewProgress(byFile, units, progress.reviewed);
  const selected = props.selected;
  const current =
    (selected && units.find((unit) => matchesHunk(selected, unit))) ?? units[pending[0] ?? 0];
  // When two entries share the current metadata, stay in the reader's chosen entry.
  const file =
    entries.find((entry) => entry.index === preferredIndex && entry.units.has(current)) ??
    entries.find((entry) => entry.units.has(current));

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
  }, [current, file?.index, progress.ready, sources.loads]);

  if (progress.error && !progress.ready)
    return (
      <p role="alert">
        {progress.error} <button onClick={progress.retry}>Retry</button>
      </p>
    );
  // Wait for classification so a late import fold cannot move the approval target.
  if (!progress.ready || sources.loads) return <p role="status">Preparing hunks…</p>;
  if (!file) return <p>No reviewable hunks</p>;

  const position = units.indexOf(current);
  const currentIndex = file.index;
  const reviewed = progress.reviewed(current);
  // Wrap in either direction, excluding the current hunk. I.e. from 4 with 1, 2 and 4
  // pending, back goes to 2 and forward wraps to 1. With only 4 left, both jumps disable.
  const before = pending.filter((index) => index < position);
  const after = pending.filter((index) => index > position);
  const previous = before.at(-1) ?? after.at(-1);
  const next = after[0] ?? before[0];
  const composing = Boolean(props.comments.active && !props.comments.active.choosing);

  /** Prefer the current entry for shared metadata unless the reader chooses another in the picker. */
  function select(unit: HunkIdentity, index = currentIndex) {
    setPreferredIndex(index);
    props.select(unit);
  }

  /** Select the visible hunk without changing the scroll position. */
  function selectHere(unit: HunkIdentity) {
    if (unit === current) return;
    touched.current = unit;
    select(unit);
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
    selectHere(units[Number(target.dataset.mobileHunk)]);
  }

  /** Advance optimistically, wrapping to any hunk skipped earlier. Stay on the last approval for undo. */
  function toggle() {
    if (!progress.save(current, !reviewed)) return;
    select(reviewed || next === undefined ? current : units[next]);
  }

  return (
    <>
      <progress
        aria-label="Review progress"
        value={units.length - pending.length}
        max={units.length}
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
          Hunk {position + 1} of {units.length}
        </span>
      </div>
      {pickingFile && (
        <FilePicker
          touch
          files={entries.map((entry) => files[entry.index])}
          index={entries.indexOf(file)}
          hunkProgress={entries}
          onSelect={(index) => select(entries[index].target, entries[index].index)}
          onClose={() => setPickingFile(false)}
        />
      )}
      {!composing && current.path.includes("/") && (
        <div className="mobile-path">{current.path}</div>
      )}
      <section
        className="mobile-edit"
        key={file.index}
        aria-label="File hunks"
        ref={viewport}
        onScroll={followScroll}
      >
        <div>
          {units.map((unit, i) => {
            if (!file.units.has(unit)) return null;
            const selected = unit === current;
            const approved = progress.reviewed(unit);
            return (
              <article
                key={i}
                data-mobile-hunk={i}
                data-reviewed={approved || undefined}
                ref={selected ? active : null}
                aria-current={selected ? "step" : undefined}
                onClick={() => selectHere(unit)}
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
                {unit.kind === "metadata" ? (
                  <pre>{texts.get(unit)?.diffText || "File metadata changed"}</pre>
                ) : (
                  <HunkDiff path={unit.path} text={texts.get(unit)!} comments={props.comments} />
                )}
              </article>
            );
          })}
        </div>
        {!composing && <p className="mobile-hint">Tap a line to comment</p>}
        <Link className="mobile-desktop" href={diff.desktop}>
          Open full diff
        </Link>
      </section>
      {!composing && (
        <nav className="mobile-controls" aria-label="Hunk navigation">
          <button
            aria-label="Previous unreviewed hunk"
            disabled={previous === undefined}
            onClick={() => previous !== undefined && select(units[previous])}
          >
            «
          </button>
          <button
            aria-label="Previous hunk"
            disabled={!position}
            onClick={() => select(units[position - 1])}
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
            disabled={position === units.length - 1}
            onClick={() => select(units[position + 1])}
          >
            ›
          </button>
          <button
            aria-label="Next unreviewed hunk"
            disabled={next === undefined}
            onClick={() => next !== undefined && select(units[next])}
          >
            »
          </button>
        </nav>
      )}
    </>
  );
}

/** Count review units per file and keep pending positions in review order for the arrows. */
function reviewProgress(
  byFile: Set<HunkIdentity>[],
  units: HunkIdentity[],
  reviewed: (unit: HunkIdentity) => boolean,
) {
  const pending: number[] = [];
  const unapproved = new Set<HunkIdentity>();
  for (const [index, unit] of units.entries()) {
    if (!reviewed(unit)) {
      pending.push(index);
      unapproved.add(unit);
    }
  }

  // Omit files without reviewable changes. Completed entries reopen at their first change.
  const entries = [];
  for (const [index, changes] of byFile.entries()) {
    const first = changes.values().next().value;
    if (!first) continue;
    const remaining = [...changes].filter((unit) => unapproved.has(unit));
    entries.push({
      index,
      units: changes,
      total: changes.size,
      reviewed: changes.size - remaining.length,
      complete: !remaining.length,
      target: remaining[0] ?? first,
    });
  }
  return { entries, pending };
}

/**
 * Render only this edit, retaining its original old and new line numbers for comments.
 *
 * The renderer puts both the code and the gutter in a shadow root.
 */
function HunkDiff(props: { path: string; text: HunkText; comments: MobileComments }) {
  const file = useMemo(
    () => parsePatch(renderHunkTexts(props.path, [props.text]))[0],
    [props.path, props.text],
  );
  const comments = props.comments;
  const diff = useRef<HTMLDivElement>(null);
  const line = comments.line;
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
  const threads = comments.threads.filter(
    (thread) => thread.location.path === props.path && rowOf(file, thread.location) !== undefined,
  );
  return (
    <>
      <div
        className="mobile-diff"
        ref={diff}
        onClick={(event) => {
          // A tap while typing must not move the draft to a different line.
          if (comments.active && !comments.active.choosing) return;
          if (window.getSelection()?.isCollapsed === false) return;
          const origin = event.nativeEvent.composedPath()[0];
          const row = origin instanceof Element && origin.closest<HTMLElement>("[data-line-index]");
          const line = row && lineLocation(file, rowLineIndex(row));
          if (line) comments.open({ line });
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
          <MobileThread key={thread.id} thread={thread} comments={comments} />
        ))}
      </div>
    </>
  );
}

/**
 * Show the same thread in its hunk and in the review-wide list, where the path matters too.
 *
 * Keep the original AI question visible even when a long answer arrives.
 */
export function MobileThread(props: {
  thread: LineThread;
  comments: MobileComments;
  showPath?: boolean;
}): ReactElement {
  const { thread, comments } = props;
  const { path, line } = thread.location;
  const preview = thread.marker.type === "ai" ? thread.comments[0] : thread.comments.at(-1);
  return (
    <button
      disabled={Boolean(comments.active)}
      onClick={() => comments.open({ line: thread.location, threadId: thread.id })}
    >
      <span>
        <ThreadLabel marker={thread.marker} /> ·{" "}
        {props.showPath ? `${path}:${line}` : `Line ${line}`}
        {thread.outdated && " · Outdated"}
        {thread.resolved && " · Resolved"}
      </span>
      {Boolean(thread.unreadCount) && <b>{thread.unreadCount} unread</b>}
      <strong>{preview?.body}</strong>
    </button>
  );
}
