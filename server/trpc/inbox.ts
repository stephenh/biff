import { type } from "arktype";
import { procedure, router } from "./init";
import { PullRequestRef } from "./refs";
import type { InboxPR, InboxQueue, PersonalState } from "../../shared/inbox";
import { reviewAlias } from "../../shared/reviewAlias";

/** The PR after a triage command; every command except undo returns its own undo token and prior state. */
type TriageReceipt = { item?: InboxPR; undo?: string; previous?: PersonalState };

/** One queue's saved preferences. */
type InboxPreferences = NonNullable<InboxQueue["preferences"]>;

/** Which queue: the reader's own PRs, or PRs that request their review. */
const QueueView = "'authored' | 'requested'";

/** A timestamp in epoch milliseconds, at most eight days ahead, which bounds snoozes and restores. */
const PersonalTime = type("number.integer >= 0").narrow(
  (value, ctx) =>
    value <= Date.now() + 8 * 86_400_000 || ctx.reject({ message: "Invalid personal inbox state" }),
);

/** One personal triage command; clients never write arbitrary inbox fields. */
const InboxAction = type({ action: "'archive' | 'restore' | 'unsnooze' | 'snooze'" })
  .or({
    action: "'set'",
    personal: { archived: "boolean", snoozeUntil: PersonalTime, restoredUntil: PersonalTime },
  })
  .or({ action: "'undo'", token: "0 < string <= 200" });

/** The reader's PR inbox: queues, triage, and acknowledging new changes. */
export const inboxRouter = router({
  /** One queue from SQLite. Reading never waits for GitHub; the backend syncs on its own schedule. */
  queue: procedure
    .input(type({ view: QueueView }))
    .query((options): InboxQueue => options.ctx.services.inbox.queue(options.input.view)),

  /** Start a GitHub sync of one queue, then answer the saved queue without waiting for it. */
  refresh: procedure
    .input(type({ view: QueueView, "archived?": "boolean" }))
    .mutation((options): InboxQueue => {
      const inbox = options.ctx.services.inbox;
      void inbox.refresh(options.input.view, options.input.archived === true);
      return inbox.queue(options.input.view);
    }),

  /** Remember the repository filter for one queue. */
  savePreferences: procedure
    .input(type({ view: QueueView, repository: "string <= 200" }))
    .mutation((options): InboxPreferences => {
      return options.ctx.services.inbox.preferences(options.input.view, {
        repository: options.input.repository,
      });
    }),

  /** Keep a PR opened by URL in the inbox, even when no queue would include it. */
  track: procedure.input(type({ pr: PullRequestRef })).mutation(async (options): Promise<void> => {
    await options.ctx.services.inbox.track(options.input.pr.repo, String(options.input.pr.number));
  }),

  /** Archive, restore, snooze, or set a PR's personal state; `undo` reverts one earlier command by its token. */
  triage: procedure
    .input(type({ pr: PullRequestRef, change: InboxAction }))
    .mutation((options): Promise<TriageReceipt> => {
      return options.ctx.services.inbox.save(reviewAlias(options.input.pr), options.input.change);
    }),

  /** Mark a PR's new changes reviewed, up to the changes version the reader saw. */
  acknowledgeChanges: procedure
    .input(type({ pr: PullRequestRef, head: "0 < string <= 200", version: "number.integer >= 0" }))
    .mutation(async (options): Promise<void> => {
      const input = options.input;
      await options.ctx.services.inbox.acknowledgeChanges(reviewAlias(input.pr), {
        head: input.head,
        version: input.version,
      });
    }),
});
