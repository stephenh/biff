import { type } from "arktype";
import { procedure, router } from "./init";
import { PullRequestRef } from "./refs";
import type { InboxPR, InboxList, PersonalState } from "../../shared/inbox";
import { reviewAlias } from "../../shared/reviewAlias";

/** The PR after a triage command; every command except undo returns its own undo token and prior state. */
type TriageReceipt = { item?: InboxPR; undo?: string; previous?: PersonalState };

/** One tab's saved preferences. */
type InboxPreferences = NonNullable<InboxList["preferences"]>;

/** Which inbox tab: My PRs, or Needs Review for PRs that request the reader's review. */
const InboxTab = "'authored' | 'requested'";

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

/** The reader's PR inbox: its tabs' lists, triage, and acknowledging new changes. */
export const inboxRouter = router({
  /** One tab's list from SQLite. Reading never waits for GitHub; the backend syncs on its own schedule. */
  list: procedure
    .input(type({ tab: InboxTab }))
    .query((options): InboxList => options.ctx.services.inbox.list(options.input.tab)),

  /** Start a GitHub sync of one tab, then answer its saved list without waiting for it. */
  refresh: procedure
    .input(type({ tab: InboxTab, "archived?": "boolean" }))
    .mutation((options): InboxList => {
      const inbox = options.ctx.services.inbox;
      void inbox.refresh(options.input.tab, options.input.archived === true);
      return inbox.list(options.input.tab);
    }),

  /** Remember the repository filter for one tab. */
  savePreferences: procedure
    .input(type({ tab: InboxTab, repository: "string <= 200" }))
    .mutation((options): InboxPreferences => {
      return options.ctx.services.inbox.preferences(options.input.tab, {
        repository: options.input.repository,
      });
    }),

  /** Keep a PR opened by URL in the inbox, even when no tab would include it. */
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
