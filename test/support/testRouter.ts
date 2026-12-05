import { initTRPC } from "@trpc/server";
import type { Services } from "../../src/server/daemon/services";
import { deleteWorkspace, upsertWorkspace } from "../../src/server/workspaces/workspaceStore";
import type { FakeGitHub } from "../fakes/FakeGitHub";
import type {
  FakeWorkingCopy,
  FakeWorkingCopyOptions,
  FakeWorkspaceProvider,
} from "../fakes/FakeWorkspaceProvider";

/** What the browser-test server holds for one test: the real services and the fakes behind them. */
export interface TestServer {
  services: Services;
  github: FakeGitHub;
  workingCopies: FakeWorkspaceProvider;
  /** Replace the database, the fakes and the services with fresh ones. */
  reset(): Promise<void>;
}

const t = initTRPC.context<{ server: TestServer }>().create();

/**
 * Test-only procedures that browser specs use to arrange state the real API can't create.
 *
 * Only `test/support/browserServer.ts` mounts this router; `src/server/daemon/index.ts` never does.
 * Every procedure creates, reads, updates or deletes one kind of thing. There are no scenario or
 * seed procedures: each test arranges exactly the data it needs in its own `// Given` section.
 * See test/README.md.
 */
export const testRouter = t.router({
  /** Start the next test from an empty database and empty fakes. */
  reset: t.procedure.mutation(async (options): Promise<void> => {
    await options.ctx.server.reset();
  }),

  /** Working copies: one bookmark whose single commit changes some files. */
  workingCopies: t.router({
    /** Register a working copy, as `biff` does for a jj repository. */
    create: t.procedure
      .input((input: unknown) => input as FakeWorkingCopyOptions)
      .mutation((options): FakeWorkingCopy => {
        const server = options.ctx.server;
        if (server.workingCopies.workingCopies.has(options.input.id))
          throw new Error(`Working copy already exists: ${options.input.id}`);
        const copy = server.workingCopies.save(options.input);
        upsertWorkspace(server.services.storage.db, copy.workspace);
        return copy;
      }),

    /** Replace a working copy's change with a new commit, as amending it in jj would. */
    update: t.procedure
      .input((input: unknown) => input as FakeWorkingCopyOptions)
      .mutation((options): FakeWorkingCopy => {
        const server = options.ctx.server;
        if (!server.workingCopies.workingCopies.has(options.input.id))
          throw new Error(`Working copy not found: ${options.input.id}`);
        return server.workingCopies.save(options.input);
      }),

    /** Unregister a working copy and forget its files. */
    delete: t.procedure
      .input((input: unknown) => input as { id: string })
      .mutation((options): void => {
        const server = options.ctx.server;
        server.workingCopies.workingCopies.delete(options.input.id);
        deleteWorkspace(server.services.storage.db, options.input.id);
      }),
  }),
});

export type TestRouter = typeof testRouter;
