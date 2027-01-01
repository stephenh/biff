import { useId, useRef, useState, type KeyboardEvent } from "react";
import { Link } from "wouter";
import type { PullRequestStatus, StackPosition } from "../../shared/pullRequests/pullRequests";
import { UnreadThreadBadge } from "../discussions/UnreadThreadBadge";
import { ModalHeader } from "../ui/ModalHeader";
import { ProgressRing } from "../ui/ProgressRing";
import { PullRequestStatusIndicators } from "./PullRequestStatusIndicators";
import { useResource, resourceLabel } from "../resources/resource";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import { matchesShortcut, type Shortcut } from "../app/shortcuts";
import { trpc } from "../resources/trpc";

const stackNavigationShortcuts: Shortcut[] = [
  { keys: "j", aliases: ["ArrowDown"], description: "Next PR" },
  { keys: "k", aliases: ["ArrowUp"], description: "Previous PR" },
  { keys: "Home", description: "First PR" },
  { keys: "End", description: "Last PR" },
];

/**
 * Show a PR's position in its stack, such as 1/4, on a button beside the PR's title.
 *
 * The button opens a list of the stack's PRs, where the reader can switch to another one. When the
 * stack splits, the list omits the PRs on other branches (see `stackPosition`).
 */
export function PullRequestStack(props: {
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

  return (
    <nav className="pr-stack" aria-label="PR stack">
      <button
        className="pr-stack-trigger"
        popoverTarget={id}
        aria-label={`Stack: PR ${stack.position} of ${stack.total}`}
      >
        <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="m2 5 6-3 6 3-6 3-6-3Zm0 3 6 3 6-3M2 11l6 3 6-3"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinejoin="round"
          />
        </svg>
        {stack.position}/{stack.total}
      </button>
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
                <StackProgress progress={pr.progress} />
                <span className="pr-stack-title">
                  #{pr.number} {pr.title}
                </span>
                <StackUnread count={pr.unreadThreads} />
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

/** Show how many of a stacked PR's hunks are reviewed, or a dash when `progress` is undefined. */
function StackProgress(props: { progress?: { reviewed: number; total: number } }) {
  const progress = props.progress;
  const label = progress
    ? `${progress.reviewed} of ${progress.total} hunks reviewed`
    : "Hunk progress unavailable for the current PR comparison";
  // `progress` is undefined when Biff hasn't compared the PR at its current head and base. I.e. the
  // author pushed after the reader last opened it. The total is unknown, so show an empty ring.
  // A total of 0 means the PR has no hunks to review, so show a full ring.
  const fraction = progress ? (progress.total ? progress.reviewed / progress.total : 1) : 0;
  return (
    <span className="pr-stack-progress" title={label}>
      <ProgressRing label={label} fraction={fraction} />
      <span aria-hidden="true">{progress ? `${progress.reviewed}/${progress.total}` : "—"}</span>
    </span>
  );
}

/** Show how many of a stacked PR's threads have unread messages, or nothing when there are none. */
function StackUnread(props: { count: number }) {
  if (!props.count) return null;
  const label = `${props.count} unread ${props.count === 1 ? "thread" : "threads"}`;
  return (
    <span className="pr-stack-unread" role="img" aria-label={label}>
      <UnreadThreadBadge count={props.count} />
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
  // While the stack is open, poll each neighbor's saved status. When that status is missing or at
  // least a minute old, the server also refreshes the neighbor from GitHub. The refresh imports
  // new replies, so the next `pr.stack` poll counts them. Until Biff saves a status, the row shows
  // no indicators.
  const status = useResource<PullRequestStatus>(
    props.current
      ? null
      : {
          key: `${reviewAlias(pr)}/status`,
          label: resourceLabel("Refresh PR status", pr),
          cached: (signal, refresh) => trpc.pr.status.query({ pr, refresh }, { signal }),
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
