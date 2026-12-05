import { useId, useState } from "react";
import type { FailedCheck } from "../../shared/types";
import { useResource, resourceLabel } from "../resources/api";
import { reviewAlias } from "../../shared/reviewAlias";
import { ModalHeader } from "../ui/ModalHeader";
import { ActivityScope } from "../resources/ActivityStatus";
import { trpc } from "../resources/trpc";

/**
 * Fetch provider links on demand so failed checks are actionable without slowing the PR list.
 *
 * Native popover dismissal leaves the review and its drafts intact while a read is pending.
 */
export function FailedChecks(props: { repository: string; number: string | number }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const pr = { repo: props.repository, number: Number(props.number) };
  const checks = useResource<FailedCheck[]>(
    open
      ? {
          key: `${reviewAlias(pr)}/failed-checks`,
          label: resourceLabel("Load failed CI checks", pr),
          load: (signal) => trpc.pr.failedChecks.query({ pr }, { signal }),
        }
      : null,
  );

  return (
    <>
      <button
        className="pr-ci-failing"
        aria-label="CI failing"
        title="Show failed CI checks"
        popoverTarget={id}
      >
        ×
      </button>
      <section
        id={id}
        className="failed-checks-popover"
        popover="auto"
        role="dialog"
        aria-labelledby={`${id}-title`}
        onToggle={(event) => setOpen(event.newState === "open")}
      >
        <ModalHeader
          title="Failed CI checks"
          titleId={`${id}-title`}
          closeLabel="Close failed CI checks"
          popoverTarget={id}
          shortcuts={[
            { keys: "Tab", description: "Choose a check" },
            { keys: "Enter", description: "Open check in a new tab" },
            { keys: "Escape", description: "Close" },
          ]}
        />
        <ActivityScope scope={checks.activity} />
        {checks.loading && !checks.data && (
          <p className="muted" aria-busy="true">
            Loading failed checks…
          </p>
        )}
        {checks.data?.length === 0 && (
          <p className="muted">No failed checks on the current head. CI status may have changed.</p>
        )}
        <ul className="failed-checks-list">
          {checks.data?.map((check, index) => (
            <li key={`${check.url}:${index}`}>
              <a href={check.url} target="_blank" rel="noopener noreferrer">
                {check.name}
                <span aria-hidden="true">↗</span>
              </a>
            </li>
          ))}
        </ul>
        <a
          className="failed-checks-all"
          href={`https://github.com/${props.repository}/pull/${props.number}/checks`}
          target="_blank"
          rel="noopener noreferrer"
        >
          All checks on GitHub ↗
        </a>
      </section>
    </>
  );
}
