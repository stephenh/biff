import { type } from "arktype";
import { procedure, router } from "../../trpc/init";
import { PullRequestRef } from "../../trpc/refs";
import type { InboxPR, InboxList, InboxStatus } from "../../../shared/prs/inbox/inbox";
import type { PrUserState } from "../../../shared/prs/prUserState";
import { reviewAlias } from "../../../shared/reviews/reviewAliases";

/** The PR after a triage command, and its personal state before, which Undo restores. */
type TriageReceipt = { item?: InboxPR; previous: PrUserState };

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
const InboxAction = type({ action: "'archive' | 'restore' | 'unsnooze' | 'snooze'" }).or({
  action: "'set'",
  personal: { archived: "boolean", snoozeUntil: PersonalTime, restoredUntil: PersonalTime },
});

/** The reader's PR inbox: its tabs' lists, triage, and acknowledging new changes. */
export const inboxRouter = router({
  /**
   * One tab's list from SQLite, which the browser polls. Reading never waits for GitHub; the backend
   * syncs on its own schedule.
   *
   * `archived` also lists archived PRs. `version` is the version of the list the browser has, if it
   * has one. When that list is current, the answer leaves out the PRs, which can take hundreds of
   * kilobytes.
   */
  list: procedure
    .input(type({ tab: InboxTab, "archived?": "boolean", "version?": "string" }))
    .query((options): InboxList | InboxStatus => {
      const input = options.input;
      const list = options.ctx.services.inbox.list(input.tab, input.archived === true);
      if (list.version !== input.version) return list;
      return {
        version: list.version,
        updatedAt: list.updatedAt,
        refreshing: list.refreshing,
        error: list.error,
      };
    }),

  /**
   * Start a GitHub sync of one tab, without waiting for it.
   *
   * When `archived` is true, the sync also reads the tab's archived PRs, except those that closed over 90
   * days ago. Otherwise it skips
   * manually archived PRs that no longer match GitHub's search.
   */
  refresh: procedure
    .input(type({ tab: InboxTab, "archived?": "boolean" }))
    .mutation((options): void => {
      void options.ctx.services.inbox.refresh(options.input.tab, options.input.archived === true);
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
    await options.ctx.services.inbox.track(options.input.pr.repo, options.input.pr.number);
  }),

  /** Archive, restore, snooze, or set a PR's personal state; Undo sets the state a command answered with. */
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
