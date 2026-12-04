import { type } from "arktype";
import { workspaceContents } from "./files";
import { procedure, router } from "./init";
import type { WorkingCopy } from "../../shared/types";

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

  /** Forget a working copy by removing its registration; its files stay on disk. */
  remove: procedure.input(type({ id: "0 < string <= 200" })).mutation(async (options): Promise<void> => {
    await options.ctx.services.workspaces.remove(options.input.id);
  }),
});
