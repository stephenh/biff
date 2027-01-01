import { type } from "arktype";
import { prepareLocalReview } from "../reviews/prepareLocalReview";
import { findOrCreateLocalReview } from "../reviews/localReviews";
import { PathOrRevision } from "../trpc/schemas";
import type { FileDiffLoadedFiles } from "@pierre/diffs";
import { procedure, router } from "../trpc/init";
import type {
  LocalSnapshot,
  WorkingCopy,
  WorkingFile,
  WorkingFileWrite,
} from "../../shared/workingCopies/workingCopies";
import type { ReviewIdentity } from "../../shared/reviews/reviews";

/** A filesystem path the reader typed, such as `~/homebound/graphql-service`. */
const Path = type("string.nonblank").and("string <= 4096");

/** Registered working copies. The browser and the `biff` CLI both register them with `add`. */
export const workingCopiesRouter = router({
  /** Every registered working copy. */
  list: procedure.query((options): Promise<WorkingCopy[]> =>
    options.ctx.services.workingCopies.list(),
  ),

  /** Register one JJ or Git working copy. */
  add: procedure
    .input(type({ path: Path, "name?": Path }))
    .mutation((options): Promise<WorkingCopy> =>
      options.ctx.services.workingCopies.add(options.input.path, options.input.name),
    ),

  /** Register every working copy found inside a folder. */
  discover: procedure
    .input(type({ path: Path }))
    .mutation((options): Promise<WorkingCopy[]> =>
      options.ctx.services.workingCopies.discover(options.input.path),
    ),

  /** Both versions of one file at a working-copy commit, for the local diff viewer. */
  contents: procedure
    .input(
      type({
        id: "0 < string <= 200",
        commit: PathOrRevision,
        path: PathOrRevision,
        "base?": PathOrRevision,
      }),
    )
    .mutation((options): Promise<FileDiffLoadedFiles> => {
      const input = options.input;
      return options.ctx.services.workingCopies.contents(
        input.id,
        input.commit,
        input.path,
        input.base,
      );
    }),

  /** One file's text as it is on disk now, with the hash a write of it must present. */
  file: procedure
    .input(type({ id: "0 < string <= 200", path: PathOrRevision }))
    .query((options): Promise<WorkingFile> =>
      options.ctx.services.workingCopies.readFile(options.input.id, options.input.path),
    ),

  /**
   * Overwrite one file on disk with text edited in the browser.
   *
   * `hash` names the contents the edit started from. If the file on disk has other contents, this
   * writes nothing and returns them, so the reader decides which version to keep.
   */
  writeFile: procedure
    .input(
      type({
        id: "0 < string <= 200",
        path: PathOrRevision,
        // An empty file is a valid edit.
        contents: "string",
        hash: /^[a-f0-9]{64}$/,
      }),
    )
    .mutation((options): Promise<WorkingFileWrite> => {
      const input = options.input;
      return options.ctx.services.workingCopies.writeFile(
        input.id,
        input.path,
        input.contents,
        input.hash,
      );
    }),

  /**
   * One working copy's snapshot: a revision (`rev`), or a bookmark's changes since its base.
   *
   * Opening also finds or creates the bookmark's review. It saves no snapshot, because only agent
   * sessions save snapshots. `changes` narrows a bookmark snapshot to one commit, chosen after the
   * bookmark's base is known, because the PR range can include commits below the locally inferred
   * parent bookmark. `follow` tracks `@`.
   */
  openDiff: procedure
    .input(
      type({
        id: "0 < string <= 200",
        "rev?": "string <= 1000",
        "bookmark?": "string <= 1000",
        "changes?": "string <= 1000",
        "follow?": "boolean",
      }),
    )
    .query(async (options): Promise<LocalSnapshot> => {
      const input = options.input;
      const services = options.ctx.services;
      const snapshot = input.rev
        ? await services.workingCopies.revisionSnapshot(input.id, input.rev)
        : await services.workingCopies.bookmarkSnapshot(
            input.id,
            input.bookmark,
            "all",
            undefined,
            input.follow ? true : undefined,
          );
      const prepared = await prepareLocalReview(
        services.storage,
        snapshot,
        services.github,
        services.workingCopies,
      );
      const changes = input.changes || "all";
      if (input.rev || changes === "all") return prepared;
      const selected = await services.workingCopies.bookmarkSnapshot(
        input.id,
        prepared.bookmark,
        changes,
        prepared.base?.commit_id,
        prepared.followWorkingCopy,
      );
      return { ...selected, baseLabel: prepared.baseLabel, baseOverride: undefined };
    }),

  /** Start a new review for a bookmark, even before its previous PR closes. */
  startReview: procedure
    .input(type({ id: "0 < string <= 200", bookmark: "string <= 1000" }))
    .mutation(async (options): Promise<ReviewIdentity> => {
      const snapshot = await options.ctx.services.workingCopies.bookmarkSnapshot(
        options.input.id,
        options.input.bookmark,
      );
      return findOrCreateLocalReview(options.ctx.services.storage, snapshot, true);
    }),

  /** Bring a stale JJ workspace up to date before the browser retries its review. */
  updateStale: procedure
    .input(type({ id: "0 < string <= 200" }))
    .mutation((options): Promise<void> =>
      options.ctx.services.workingCopies.updateStale(options.input.id),
    ),

  /** Forget a working copy by removing its registration; its files stay on disk. */
  remove: procedure
    .input(type({ id: "0 < string <= 200" }))
    .mutation(async (options): Promise<void> => {
      await options.ctx.services.workingCopies.remove(options.input.id);
    }),
});
