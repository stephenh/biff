import { type } from "arktype";
import { prepareLocalReview } from "../localReview";
import { acceptSnapshot } from "../reviewSnapshots";
import { localReview } from "../reviewStore";
import { workspaceContents } from "./files";
import { procedure, router } from "./init";
import { requireStorage } from "./refs";
import type { LocalReview, WorkingCopy } from "../../shared/types";
import type { ReviewIdentity } from "../../shared/progress";

/** A filesystem path the reader typed, such as `~/homebound/graphql-service`. */
const Path = type("string.nonblank").and("string <= 4096");

/** Registered working copies. `POST /api/workspaces` stays HTTP for the `biff` CLI. */
export const workspacesRouter = router({
  /** Every registered working copy. */
  list: procedure.query((options): Promise<WorkingCopy[]> => options.ctx.services.workspaces.list()),

  /** Register one JJ or Git working copy. */
  add: procedure.input(type({ path: Path, "name?": Path })).mutation((options): Promise<WorkingCopy> => options.ctx.services.workspaces.add(options.input.path, options.input.name)),

  /** Register every working copy found inside a folder. */
  discover: procedure.input(type({ path: Path })).mutation((options): Promise<WorkingCopy[]> => options.ctx.services.workspaces.discover(options.input.path)),

  contents: workspaceContents,

  /**
   * One working copy's review: a revision (`rev`), or a bookmark's changes since its base.
   *
   * `changes` narrows a bookmark review to one commit, chosen after the bookmark's base is known, because
   * the PR range can include commits below the locally inferred parent bookmark. `follow` tracks `@`.
   */
  review: procedure.input(type({ id: "0 < string <= 200", "rev?": "string <= 1000", "bookmark?": "string <= 1000", "changes?": "string <= 1000", "follow?": "boolean" })).query(async (options): Promise<LocalReview> => {
    const input = options.input;
    const services = options.ctx.services;
    const snapshot = input.rev ? await services.workspaces.review(input.id, input.rev) : await services.workspaces.bookmarkReview(input.id, input.bookmark, "all", undefined, input.follow ? true : undefined);
    const prepared = services.storage ? await prepareLocalReview(services.storage, snapshot, services.github, services.workspaces) : snapshot;
    const changes = input.changes || "all";
    if (input.rev || changes === "all") return prepared;
    const selected = await services.workspaces.bookmarkReview(input.id, prepared.bookmark, changes, prepared.base?.commit_id, prepared.followWorkingCopy);
    const narrowed = { ...selected, baseLabel: prepared.baseLabel, baseOverride: undefined };
    return services.storage ? acceptSnapshot(services.storage.db, narrowed) : narrowed;
  }),

  /** Start a new review lifetime for a bookmark, even before its previous PR closes. */
  startReview: procedure.input(type({ id: "0 < string <= 200", bookmark: "string <= 1000" })).mutation(async (options): Promise<ReviewIdentity> => {
    const snapshot = await options.ctx.services.workspaces.bookmarkReview(options.input.id, options.input.bookmark);
    return localReview(requireStorage(options.ctx), snapshot, true);
  }),

  /** Forget a working copy by removing its registration; its files stay on disk. */
  remove: procedure.input(type({ id: "0 < string <= 200" })).mutation(async (options): Promise<void> => {
    await options.ctx.services.workspaces.remove(options.input.id);
  }),
});
