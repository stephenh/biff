import { type } from "arktype";
import { TRPCError } from "@trpc/server";
import type { Inbox } from "../inbox";
import { procedure, router, type ApiContext } from "./init";
import { PullRequestRef } from "./refs";
import type { InboxPR, InboxQueue, PersonalState } from "../../shared/inbox";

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
    .query((options): InboxQueue => requireInbox(options.ctx).queue(options.input.view)),

  /** Start a GitHub sync of one queue, then answer the saved queue without waiting for it. */
  refresh: procedure
    .input(type({ view: QueueView, "archived?": "boolean" }))
    .mutation((options): InboxQueue => {
      const inbox = requireInbox(options.ctx);
      void inbox.refresh(options.input.view, options.input.archived === true);
      return inbox.queue(options.input.view);
    }),

  /** Remember the repository filter for one queue. */
  savePreferences: procedure
    .input(type({ view: QueueView, repository: "string <= 200" }))
    .mutation((options): InboxPreferences => {
      return requireInbox(options.ctx).preferences(options.input.view, {
        repository: options.input.repository,
      });
    }),

  /** Keep a PR opened by URL in the inbox, even when no queue would include it. */
  track: procedure.input(type({ pr: PullRequestRef })).mutation(async (options): Promise<void> => {
    await requireInbox(options.ctx).track(options.input.pr.repo, String(options.input.pr.number));
  }),

  /** Archive, restore, snooze, or set a PR's personal state; `undo` reverts one earlier command by its token. */
  triage: procedure
    .input(type({ pr: PullRequestRef, change: InboxAction }))
    .mutation((options): Promise<TriageReceipt> => {
      return requireInbox(options.ctx).save(
        `${options.input.pr.repo.toLowerCase()}/${options.input.pr.number}`,
        options.input.change,
      );
    }),

  /** Mark a PR's new changes reviewed, up to the changes version the reader saw. */
  acknowledgeChanges: procedure
    .input(type({ pr: PullRequestRef, head: "0 < string <= 200", version: "number.integer >= 0" }))
    .mutation(async (options): Promise<void> => {
      const input = options.input;
      await requireInbox(options.ctx).acknowledgeChanges(
        `${input.pr.repo.toLowerCase()}/${input.pr.number}`,
        { head: input.head, version: input.version },
      );
    }),
});

/** The inbox service is optional in tests and tools; procedures that need it fail clearly without it. */
function requireInbox(ctx: ApiContext): Inbox {
  if (!ctx.services.inbox)
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "The PR inbox is unavailable" });
  return ctx.services.inbox;
}
