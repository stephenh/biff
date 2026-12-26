import { useId, useRef, useState, type KeyboardEvent } from "react";
import { Link } from "wouter";
import type { PullRequestStatus, StackPosition } from "../../shared/pullRequests/pullRequests";
import { ModalHeader } from "../ui/ModalHeader";
import { ProgressRing } from "../ui/ProgressRing";
import { PullRequestStatusIndicators } from "./PullRequestStatusIndicators";
import { useResource, resourceLabel } from "../resources/resource";
import { reviewAlias } from "../../shared/reviewAlias";
import { matchesShortcut, type Shortcut } from "../app/shortcuts";
import { trpc } from "../resources/trpc";

const stackNavigationShortcuts: Shortcut[] = [
  { keys: "j", aliases: ["ArrowDown"], description: "Next PR" },
  { keys: "k", aliases: ["ArrowUp"], description: "Previous PR" },
  { keys: "Home", description: "First PR" },
  { keys: "End", description: "Last PR" },
];

/**
 * Keep adjacent PRs one click away and show the whole stack without a nested select.
 *
 * The compact control fits beside the title. It shows only an icon and the position, such as 1/4, so
 * the reader opens the list to reach the adjacent PRs.
 */
export function PullRequestStack(props: {
  compact: boolean;
  repository: string;
  number: string;
  stack: StackPosition;
  status?: PullRequestStatus;
}) {
  const id = useId();
  const popup = useRef<HTMLElement>(null);
  const selected = useRef(props.stack.position - 1);
  const [open, setOpen] = useState(false);
  const stack = props.stack;
  const previous = stack.pulls[stack.position - 2];
  const next = stack.pulls[stack.position];

  return (
    <nav className={props.compact ? "pr-stack compact" : "pr-stack"} aria-label="PR stack">
      {!props.compact && (
        <StackArrow repository={props.repository} pull={previous} label="Previous PR in stack">
          ←
        </StackArrow>
      )}
      <button
        className="pr-stack-trigger"
        popoverTarget={id}
        aria-label={`Stack: PR ${stack.position} of ${stack.total}`}
      >
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="m2 5 6-3 6 3-6 3-6-3Zm0 3 6 3 6-3M2 11l6 3 6-3"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinejoin="round"
          />
        </svg>
        {props.compact ? (
          `${stack.position}/${stack.total}`
        ) : (
          <>
            Stack {stack.position} of {stack.total}
            <span aria-hidden="true">▾</span>
          </>
        )}
      </button>
      {!props.compact && (
        <StackArrow repository={props.repository} pull={next} label="Next PR in stack">
          →
        </StackArrow>
      )}
      <section
        id={id}
        ref={popup}
        className="pr-stack-popover"
        popover="auto"
        role="dialog"
        aria-labelledby={`${id}-title`}
        onKeyDown={(event) => navigateStack(event, selected.current)}
        onToggle={(event) => {
          setOpen(event.newState === "open");
          if (event.newState === "open")
            popup.current?.querySelector<HTMLAnchorElement>('[aria-current="page"]')?.focus();
        }}
      >
        <ModalHeader
          title={`PR stack · ${stack.total} PRs`}
          titleId={`${id}-title`}
          closeLabel="Close PR stack"
          popoverTarget={id}
          shortcuts={[
            ...stackNavigationShortcuts,
            { keys: "Enter", description: "Open PR" },
            { keys: "Escape", description: "Close" },
          ]}
        />
        <ol className="pr-stack-list">
          {stack.pulls.map((pr, index) => (
            <li
              className="pr-stack-row"
              key={pr.number}
              onFocus={() => {
                selected.current = index;
              }}
            >
              <Link
                href={`/pr/${props.repository}/${pr.number}`}
                aria-current={String(pr.number) === props.number ? "page" : undefined}
                onClick={() => popup.current?.hidePopover()}
              >
                <span className="pr-stack-position">{index + 1}</span>
                <span className="pr-stack-details">
                  <span className="pr-stack-title">{pr.title}</span>
                  <span className="pr-stack-meta">
                    #{pr.number}
                    {String(pr.number) === props.number ? " · Current PR" : ""}
                  </span>
                </span>
                <StackProgress progress={pr.progress} />
              </Link>
              {open && (
                <StackStatus
                  repository={props.repository}
                  number={pr.number}
                  current={String(pr.number) === props.number}
                  status={props.status}
                />
              )}
            </li>
          ))}
        </ol>
        <p className="pr-stack-order">Base → top of stack</p>
      </section>
    </nav>
  );
}

/**
 * An arrow that opens an adjacent PR.
 *
 * `pull` is undefined when the stack has no PR in the arrow's direction. The arrow is then disabled.
 */
function StackArrow(props: {
  repository: string;
  pull?: StackPosition["pulls"][number];
  label: string;
  children: string;
}) {
  if (!props.pull)
    return (
      <button className="pr-stack-arrow" aria-label={props.label} disabled>
        {props.children}
      </button>
    );
  return (
    <Link
      className="pr-stack-arrow"
      href={`/pr/${props.repository}/${props.pull.number}`}
      aria-label={props.label}
      title={`#${props.pull.number} · ${props.pull.title}`}
    >
      {props.children}
    </Link>
  );
}

/** Missing or stale comparisons have unknown totals, not an empty completed review. */
function StackProgress(props: { progress?: { reviewed: number; total: number } }) {
  const progress = props.progress;
  const label = progress
    ? `${progress.reviewed} of ${progress.total} hunks reviewed`
    : "Hunk progress unavailable for the current PR comparison";
  const fraction = progress ? (progress.total ? progress.reviewed / progress.total : 1) : 0;
  return (
    <span className="pr-stack-progress" title={label}>
      <ProgressRing label={label} fraction={fraction} />
      <span aria-hidden="true">{progress ? `${progress.reviewed}/${progress.total}` : "—"}</span>
    </span>
  );
}

/**
 * One stack entry's status: the current PR reuses the page's status, and others load theirs while
 * the stack is open.
 */
function StackStatus(props: {
  repository: string;
  number: number;
  current: boolean;
  status?: PullRequestStatus;
}) {
  const pr = { repo: props.repository, number: props.number };
  // Neighbors read their saved status once while the stack is open; nothing saved yet shows no indicators.
  const status = useResource<PullRequestStatus | undefined>(
    props.current
      ? null
      : {
          key: `${reviewAlias(pr)}/status`,
          label: resourceLabel("Refresh PR status", pr),
          load: async (signal) => (await trpc.pr.status.query({ pr }, { signal })).data,
        },
  );
  return (
    <span className="pr-stack-status">
      <PullRequestStatusIndicators
        status={props.current ? props.status : status.data}
        repository={props.repository}
        number={props.number}
      />
    </span>
  );
}

/** Move focus within the list without stealing native dialog dismissal or link activation. */
function navigateStack(event: KeyboardEvent<HTMLElement>, selected: number) {
  if (
    event.defaultPrevented ||
    event.nativeEvent.isComposing ||
    !matchesShortcut(event.nativeEvent, stackNavigationShortcuts)
  )
    return;
  // Nested CI choosers keep their own keyboard scope.
  if (
    event.target instanceof Element &&
    event.target.closest('[role="dialog"]') !== event.currentTarget
  )
    return;
  const links = [...event.currentTarget.querySelectorAll<HTMLAnchorElement>(".pr-stack-row > a")];
  const focused = links.indexOf(document.activeElement as HTMLAnchorElement);
  const index = focused < 0 ? selected : focused;

  event.preventDefault();
  const next =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? links.length - 1
        : index + (["j", "ArrowDown"].includes(event.key) ? 1 : -1);
  links[Math.max(0, Math.min(links.length - 1, next))]?.focus();
}
