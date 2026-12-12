import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import type { FileDiffMetadata } from "@pierre/diffs";
import type { FileEntry } from "./fileOrder";
import { FileChangeTag } from "../viewer/FileChangeTag";
import { UnreadThreadBadge } from "../discussions/UnreadThreadBadge";

interface Props {
  entries: FileEntry<Pick<FileDiffMetadata, "name" | "type">>[];
  index: number;
  /** Files whose reviewable hunks are all approved. */
  reviewedPaths?: ReadonlySet<string>;
  unreadThreads?: Record<string, number>;
  currentProgress?: ReactNode;
  currentReviewToggle?: ReactNode;
  onOpenComments(index: number): void;
  onPick(): void;
  onSelect(index: number): void;
}

/** Show a file picker on narrow or touch screens. Otherwise, center the current file in the rail. */
export function FileRail(props: Props) {
  const [compact] = useState(() => matchMedia("(max-width: 950px), (any-pointer: coarse)"));
  const [showPicker, setShowPicker] = useState(compact.matches);
  useEffect(() => {
    function resize() {
      setShowPicker(compact.matches);
    }
    compact.addEventListener("change", resize);
    return () => compact.removeEventListener("change", resize);
  }, [compact]);

  if (showPicker) {
    const path = props.entries[props.index].file.name;
    return (
      <>
        {props.currentReviewToggle}
        <button className="touch-file" aria-label={`Choose file, ${path}`} onClick={props.onPick}>
          <span>
            {props.index + 1}/{props.entries.length}
          </span>
          <strong>{basename(path)}</strong>
          <span aria-hidden="true">▾</span>
        </button>
      </>
    );
  }
  return (
    <div className="file-rail">
      <div className="file-rail-track" style={{ "--file-index": props.index } as CSSProperties}>
        {props.entries.map((entry, index) => (
          <div
            className={`file-tile${index === props.index ? " current-file" : ""}`}
            key={entry.file.name}
          >
            <div className="file-name-box">
              {index === props.index && props.currentReviewToggle}
              <FileChangeTag type={entry.file.type} />
              {index === props.index ? (
                <CopyPath
                  path={entry.file.name}
                  viewed={Boolean(props.reviewedPaths?.has(entry.file.name))}
                />
              ) : (
                <button
                  className="file-neighbor"
                  title={entry.file.name}
                  aria-label={`Open ${entry.file.name}`}
                  tabIndex={Math.abs(index - props.index) === 1 ? 0 : -1}
                  onClick={() => props.onSelect(index)}
                >
                  <span
                    className={
                      props.reviewedPaths?.has(entry.file.name) ? "viewed-file" : undefined
                    }
                  >
                    {basename(entry.file.name)}
                  </span>
                </button>
              )}
              {index === props.index && props.currentProgress}
              {(props.unreadThreads?.[entry.file.name] ?? 0) > 0 && (
                <button
                  className="unread-thread-trigger"
                  aria-label={`${props.unreadThreads![entry.file.name]} unread threads in ${entry.file.name}`}
                  tabIndex={Math.abs(index - props.index) <= 1 ? 0 : -1}
                  onClick={() => props.onOpenComments(index)}
                >
                  <UnreadThreadBadge count={props.unreadThreads![entry.file.name]} />
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Copy the repository-relative path without changing the selected file. */
function CopyPath(props: { path: string; viewed: boolean }) {
  const [status, setStatus] = useState("");

  async function copy() {
    try {
      await navigator.clipboard.writeText(props.path);
      setStatus("Copied!");
    } catch {
      setStatus("Could not copy path");
    }
  }

  return (
    <>
      <button
        type="button"
        className="current-file-name"
        aria-label={`Copy path ${props.path}`}
        title={status || "Click to copy relative path"}
        onClick={() => void copy()}
        onMouseLeave={() => setStatus("")}
        onBlur={() => setStatus("")}
      >
        <span
          className={props.viewed ? "viewed-file" : undefined}
          aria-label="Current file"
          title={props.path}
        >
          {basename(props.path)}
        </span>
      </button>
      <span className="copy-path-status" role="status">
        {status}
      </span>
    </>
  );
}

/** A path's file name, for the rail's labels; the full path shows in the tooltip. */
function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}
