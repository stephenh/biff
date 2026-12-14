import { useEffect, useId, useRef, useState } from "react";
import type { FileDiffMetadata } from "@pierre/diffs";
import { FileChangeTag } from "../viewer/FileChangeTag";
import { hunkStarts } from "./navigation";
import { isAutoReviewedFile } from "../../shared/progress/hunkProgress";
import { ModalHeader } from "../ui/ModalHeader";
import { ProgressRing } from "../ui/ProgressRing";
import { pickerShortcuts } from "../app/shortcutDefinitions";
import { isTyping } from "../app/shortcuts";

interface FileHunkProgress {
  reviewed: number;
  total: number;
}

/** Browse files without loading source or changing the review until the reviewer picks a file. */
export function FilePicker(props: {
  /** Show counts directly and keep the software keyboard closed. */
  touch?: boolean;
  files: FileDiffMetadata[];
  index: number;
  /** Files whose reviewable hunks are all approved. */
  reviewedPaths?: ReadonlySet<string>;
  hunkProgress?: FileHunkProgress[];
  progressReady?: boolean;
  onSelect(index: number): void;
  onClose(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(props.index);
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const matches = props.files
    .map((file, index) => {
      const progress = props.hunkProgress?.[index];
      const unreviewed =
        !isAutoReviewedFile(file.name) &&
        (progress
          ? progress.total > progress.reviewed
          : !props.reviewedPaths?.has(file.name) && hunkStarts(file).length > 0);
      return { file, index, unreviewed, progress };
    })
    .filter((entry) => words.every((word) => entry.file.name.toLowerCase().includes(word)))
    .sort((a, b) => Number(b.unreviewed) - Number(a.unreviewed));
  // Keep selection attached to the file when saved progress changes its position.
  const active = Math.max(
    0,
    matches.findIndex((entry) => entry.index === selected),
  );

  useEffect(() => {
    const element = dialog.current!;
    const previous = document.activeElement;
    element.showModal();
    input.current?.focus();
    return () => {
      element.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  useEffect(() => {
    const option = dialog.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (props.touch) option?.focus({ preventScroll: true });
    option?.scrollIntoView({ block: "nearest" });
  }, [active, query, props.touch]);

  /** Mouse and keyboard acceptance share the same file navigation. */
  function accept(index: number) {
    props.onSelect(index);
    props.onClose();
  }

  return (
    <dialog
      ref={dialog}
      className="file-picker"
      aria-label="Go to file"
      onCancel={(event) => {
        event.preventDefault();
        props.onClose();
      }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        if (
          event.clientX < bounds.left ||
          event.clientX > bounds.right ||
          event.clientY < bounds.top ||
          event.clientY > bounds.bottom
        )
          props.onClose();
      }}
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey) return;
        if (!props.touch && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "p") {
          event.preventDefault();
          input.current?.select();
          return;
        }
        if (event.ctrlKey || event.metaKey) return;
        const down =
          event.key === "ArrowDown" || (!isTyping(event.nativeEvent) && event.key === "j");
        const up = event.key === "ArrowUp" || (!isTyping(event.nativeEvent) && event.key === "k");
        if (down || up) {
          event.preventDefault();
          if (matches.length)
            setSelected(
              matches[Math.max(0, Math.min(matches.length - 1, active + (down ? 1 : -1)))].index,
            );
        } else if (event.key === "Enter" && event.target === input.current) {
          event.preventDefault();
          if (matches[active]) accept(matches[active].index);
        }
      }}
    >
      <ModalHeader
        title="Go to file"
        closeLabel="Close file picker"
        onClose={props.onClose}
        shortcuts={
          props.touch
            ? pickerShortcuts
            : [
                ...pickerShortcuts,
                { keys: "j", description: "Next result (outside search field)" },
                { keys: "k", description: "Previous result (outside search field)" },
                { keys: "Mod+p", description: "Select search query" },
              ]
        }
      />
      {!props.touch && (
        <div className="file-picker-input">
          <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <circle cx="8.5" cy="8.5" r="5.5" stroke="currentColor" strokeWidth="1.5" />
            <path d="m13 13 4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
          <input
            ref={input}
            role="combobox"
            aria-label="Search files"
            aria-autocomplete="list"
            aria-expanded="true"
            aria-controls={`${id}-results`}
            aria-activedescendant={matches.length ? `${id}-${matches[active].index}` : undefined}
            placeholder="Go to file…"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setSelected(-1);
            }}
          />
        </div>
      )}
      <div
        className="file-picker-results"
        id={`${id}-results`}
        role="listbox"
        aria-label="Files in this review"
      >
        {matches.map((entry, index) => (
          <button
            key={entry.file.name}
            id={`${id}-${entry.index}`}
            role="option"
            aria-selected={index === active}
            tabIndex={props.touch && index === active ? 0 : -1}
            onClick={() => accept(entry.index)}
          >
            <HunkProgress
              file={entry.file}
              progress={entry.progress}
              ready={props.progressReady !== false}
              viewed={Boolean(props.reviewedPaths?.has(entry.file.name))}
            />
            <FileChangeTag type={entry.file.type} />
            <span className="file-picker-name">
              {entry.file.name.split("/").at(-1)}
              <span className="file-picker-path">{entry.file.name}</span>
            </span>
            {props.touch && entry.progress && (
              <span aria-hidden="true">
                {entry.progress.reviewed}/{entry.progress.total}
              </span>
            )}
            {Boolean(props.reviewedPaths?.has(entry.file.name)) && (
              <span className="file-picker-reviewed" aria-label="Reviewed">
                ✓
              </span>
            )}
          </button>
        ))}
      </div>
      {!matches.length && <p className="file-picker-empty">No matching files.</p>}
      <div className="file-picker-footer">
        <span role="status">
          {matches.length} {matches.length === 1 ? "file" : "files"}
        </span>
      </div>
    </dialog>
  );
}

/** A file's hunk progress in the picker. Without saved progress, it shows only the hunk count. */
function HunkProgress(props: {
  file: FileDiffMetadata;
  progress?: FileHunkProgress;
  ready: boolean;
  viewed: boolean;
}) {
  const automatic = isAutoReviewedFile(props.file.name);
  const total = props.progress?.total ?? hunkStarts(props.file).length;
  const reviewed = props.progress?.reviewed ?? (props.viewed ? total : 0);
  // Raw patches have totals but no reviewed marks, so "0 of N reviewed" would claim state Biff never saved.
  const unsaved = !props.progress && !props.viewed;
  const label = automatic
    ? "Auto-reviewed; excluded from hunk totals"
    : !props.ready
      ? "Loading hunk progress"
      : unsaved
        ? `${total} ${total === 1 ? "hunk" : "hunks"}`
        : `${reviewed} of ${total} hunks reviewed`;
  const fraction = automatic
    ? 1
    : !props.ready
      ? 0
      : total
        ? reviewed / total
        : props.viewed
          ? 1
          : 0;
  return <ProgressRing label={label} fraction={fraction} />;
}
