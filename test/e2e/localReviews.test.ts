import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, expect as browserExpect, type Browser, type Page } from "@playwright/test";
import { createApi } from "../../src/server/daemon/api";
import { AgentSessions } from "../../src/server/agentSessions/agentSessions";
import { WorkingCopies } from "../../src/server/workingCopies/workingCopies";
import { Storage } from "../../src/server/database/storage";
import { runCommand } from "../../src/server/daemon/commands";
import type { AgentSession } from "../../src/shared/agentSessions/agentSessions";
import { forwardFeedback, type FeedbackPrompt } from "../../src/integrations/feedback";
import { biffClient } from "../../src/cli/client";
import { stopServices, type Services } from "../../src/server/daemon/services";
import { FakeGitHub } from "../fakes/FakeGitHub";
import { testServices } from "../support/testServices";
import { holdRequests } from "../browser/support/requests";

describe("localReviews", () => {
  let directory: string;
  let storage: Storage;
  let repo: string;
  let sessions: AgentSessions;
  let github: FakeGitHub;
  let services: Services;
  let workingCopies: WorkingCopies;
  let server: ReturnType<typeof Bun.serve>;
  let uiServer: ReturnType<typeof Bun.spawn>;
  const uiOrigin = "http://127.0.0.1:5176";
  let browser: Browser;
  let review: AgentSession;
  // The CLI's own client, so these tests cover what `biff review` sends.
  let biff: ReturnType<typeof biffClient>;

  beforeAll(async () => {
    directory = await mkdtemp("/tmp/opencode/biff-reviews-");
    repo = join(directory, "workingCopy");
    await mkdir(repo);
    await runCommand(["jj", "git", "init"], { cwd: repo });
    await writeFile(join(repo, "example.ts"), "export const value = 1;\n");
    await runCommand(["jj", "new"], { cwd: repo });
    storage = new Storage(join(directory, "biff.sqlite"));
    github = new FakeGitHub();
    services = testServices(storage, github);
    sessions = services.agentSessions;
    workingCopies = services.workingCopies;
    const api = createApi(services);
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 60, fetch: api });
    biff = biffClient(server.url.origin);
    // Serve source through Vite so fresh checkouts do not need a pre-existing dist/.
    uiServer = Bun.spawn(
      [
        "bun",
        "node_modules/vite/bin/vite.js",
        "--host",
        "127.0.0.1",
        "--port",
        "5176",
        "--strictPort",
      ],
      {
        cwd: new URL("../..", import.meta.url).pathname,
        env: { ...process.env, BIFF_PORT: String(server.port) },
        stdout: "ignore",
        stderr: "inherit",
      },
    );
    for (let attempt = 0; attempt < 100; attempt++) {
      if (uiServer.exitCode !== null) throw new Error("Review test UI exited");
      try {
        if ((await fetch(uiOrigin)).ok) break;
      } catch {
        /* Vite is starting. */
      }
      await Bun.sleep(50);
    }
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium",
    });
  });
  beforeEach(async () => {
    await writeFile(join(repo, "example.ts"), "export const value = 2;\n");
    await rm(join(repo, "other.ts"), { force: true });
    // Agent sessions share durable threads within a review; each test starts independent work.
    const workingCopy = await workingCopies.add(repo);
    await startReview(workingCopy.id);
    review = await biff.agentSessions.start.mutate({
      path: repo,
      agentSession: `opencode:${crypto.randomUUID()}`,
    });
  });
  afterAll(async () => {
    await browser?.close();
    uiServer?.kill();
    await uiServer?.exited;
    await server?.stop(true);
    await stopServices(services);
    await rm(directory, { recursive: true, force: true });
  });

  /** Start a fresh review of the working copy's default bookmark, as the toolbar's New review does. */
  async function startReview(id: string): Promise<void> {
    await biff.workingCopies.startReview.mutate({ id, bookmark: "" });
  }

  /** The session's review, as the collaboration page names it to comment. */
  function sessionReview() {
    return { workingCopy: review.snapshot.workingCopy.id, id: review.reviewId };
  }

  /** Post an anchored comment through real JJ content lookup, then read the session it reaches. */
  async function comment(body = "Please explain this value") {
    await biff.review.createThread.mutate({
      submissionId: crypto.randomUUID(),
      review: sessionReview(),
      path: "example.ts",
      side: "RIGHT",
      line: 1,
      commitId: review.snapshot.selected.commit_id,
      baseCommitId: review.snapshot.base?.commit_id,
      body,
    });
    return biff.agentSessions.get.query({ id: review.id });
  }

  /** Reply as the agent does, by running `biff review reply`. */
  async function cliReply(threadId: string, body: string): Promise<void> {
    const cli = new URL("../../src/cli/biff.ts", import.meta.url).pathname;
    const child = Bun.spawn(["bun", cli, "review", "reply", review.id, threadId, "--body", body], {
      env: { ...process.env, BIFF_PORT: String(server.port) },
      stdout: "pipe",
      stderr: "pipe",
    });
    await new Response(child.stdout).text();
    if ((await child.exited) !== 0) throw new Error(await new Response(child.stderr).text());
  }

  /** Reply as the reader, as the collaboration page does. */
  function userReply(threadId: string, body: string) {
    return biff.review.replyToThread.mutate({
      submissionId: crypto.randomUUID(),
      review: sessionReview(),
      threadId,
      body,
    });
  }

  test("posted comments survive daemon restart with their original code excerpt", async () => {
    // Given a posted comment
    await comment();
    // When the store is reopened
    const restored = await new AgentSessions(storage).get(review.id);
    // Then the original immutable anchor and message remain available
    expect(restored.threads[0]).toMatchObject({
      anchor: {
        path: "example.ts",
        side: "RIGHT",
        line: 1,
        commitId: review.snapshot.selected.commit_id,
        excerpt: "export const value = 2;",
      },
      messages: [{ author: "user", body: "Please explain this value" }],
    });
  });

  test("concurrent replies do not overwrite one another", async () => {
    // Given a posted thread
    const posted = await comment();
    // When two clients reply concurrently
    await Promise.all(
      ["One", "Two"].map((body) =>
        biff.agentSessions.reply.mutate({
          id: review.id,
          threadId: posted.threads[0].id,
          body,
          submissionId: crypto.randomUUID(),
        }),
      ),
    );
    // Then both messages are persisted
    expect(
      (await biff.agentSessions.get.query({ id: review.id })).threads[0].messages
        .map((message) => message.body)
        .sort(),
    ).toEqual(["One", "Please explain this value", "Two"]);
  });

  test("waiting delivers a newly posted comment without consuming it", async () => {
    // Given a waiting agent
    const waiting = biff.agentSessions.wait.query({ id: review.id });
    // When the user posts feedback
    await comment("Change this");
    const delivered = await waiting;
    // Then delivery has not acknowledged the feedback
    expect(delivered).toMatchObject({
      acknowledged: 0,
      humanChangeVersion: 1,
      threads: [{ messages: [{ body: "Change this" }] }],
    });
  });

  test("acknowledging an older batch does not skip a concurrent user reply", async () => {
    // Given an agent handling the first feedback batch
    const first = await comment();
    // And a user reply arriving before the agent acknowledges that batch
    await userReply(first.threads[0].id, "Also check zero");
    // When the original batch is acknowledged
    await biff.agentSessions.acknowledge.mutate({
      id: review.id,
      version: first.humanChangeVersion,
    });
    // Then the newer feedback is still delivered
    expect(await biff.agentSessions.wait.query({ id: review.id })).toMatchObject({
      acknowledged: 1,
      humanChangeVersion: 2,
    });
  });

  test("agent replies do not wake the agent as new user feedback", async () => {
    // Given an acknowledged user comment
    const first = await comment();
    await biff.agentSessions.acknowledge.mutate({
      id: review.id,
      version: first.humanChangeVersion,
    });
    // When the agent replies
    const replied = await biff.agentSessions.reply.mutate({
      submissionId: crypto.randomUUID(),
      id: review.id,
      threadId: first.threads[0].id,
      body: "Fixed",
    });
    // Then the user-feedback cursor stays acknowledged
    expect(replied.humanChangeVersion).toBe(replied.acknowledged);
  });

  test("refreshing preserves threads on their original snapshot", async () => {
    // Given a thread on the old snapshot
    const first = await comment();
    // And edits in the working copy
    await writeFile(join(repo, "example.ts"), "// added context\nexport const value = 3;\n");
    // When the diff refreshes
    const refreshed = await biff.agentSessions.refresh.mutate({ id: review.id });
    // Then the original thread is unchanged
    expect(refreshed.threads).toEqual(first.threads);
  });

  test("a comment from a stale composer stays on the code it was written about", async () => {
    // Given edits after the browser captured a snapshot
    await writeFile(join(repo, "example.ts"), "export const value = 3;\n");
    await biff.agentSessions.refresh.mutate({ id: review.id });
    // When the old composer posts
    const posted = await comment();
    // Then the thread keeps the old snapshot's line, like any comment on an outdated diff
    expect(posted.threads[0].anchor).toMatchObject({
      commitId: review.snapshot.selected.commit_id,
      excerpt: "export const value = 2;",
    });
  });

  test("starting again resumes only the same working copy and conversation", async () => {
    // Given an existing review with feedback
    await comment();
    // When the same conversation starts again
    const resumed = await biff.agentSessions.start.mutate({
      path: repo,
      agentSession: review.agentSession,
    });
    // Then it retains the review identity
    expect(resumed.id).toBe(review.id);
  });

  test("finishing wakes a waiting agent and remains readable after restart", async () => {
    // Given a waiting agent
    const waiting = biff.agentSessions.wait.query({ id: review.id });
    // When the user finishes
    await biff.agentSessions.finish.mutate({ id: review.id });
    await waiting;
    // Then completion is persisted
    expect((await new AgentSessions(storage).get(review.id)).finished).toBe(true);
  });

  test("browser comments and CLI replies share a live thread", async () => {
    // Given the real UI connected to a review
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    try {
      await page.goto(
        `${uiOrigin}/workspaces/${review.snapshot.workingCopy.id}?review=${review.id}`,
      );
      await page.locator("[data-biff-focused]").click();
      await page.keyboard.press("c");
      // When the user posts and the agent replies through the CLI
      await page.getByLabel("Inline comment", { exact: true }).fill("Explain the new value");
      await page.getByRole("button", { name: "Save locally", exact: true }).click();
      await browserExpect(page.getByRole("dialog")).toHaveCount(0);
      const posted = await biff.agentSessions.get.query({ id: review.id });
      await page.getByRole("button", { name: /^\d+ (unread )?comments? on line 1$/ }).click();
      await cliReply(posted.threads[0].id, "It is the new default");
      // Then the reply appears through the live event stream without a page reload
      await browserExpect(page.getByText("It is the new default", { exact: true })).toBeVisible();
    } finally {
      await page.close();
    }
  }, 20_000);

  test("old review sessions are pruned when another review starts", async () => {
    // Given an abandoned review
    storage.db
      .query("UPDATE agent_sessions SET updated_at=? WHERE id=?")
      .run(new Date(Date.now() - 8 * 86400_000).toISOString(), review.id);
    // When a fresh review starts
    await biff.agentSessions.start.mutate({ path: repo });
    // Then the expired session is gone
    await expect(sessions.get(review.id)).rejects.toThrow("Review session not found");
  });

  test("a rejected host admission leaves feedback available for retry", async () => {
    // Given posted feedback for an OpenCode conversation
    await comment();
    // When host admission fails
    await forwardFeedback({
      session: review,
      signal: new AbortController().signal,
      read: () => biff.agentSessions.get.query({ id: review.id }),
      acknowledge: (version) => biff.agentSessions.acknowledge.mutate({ id: review.id, version }),
      deliver: async () => {
        throw new Error("Host disconnected");
      },
    }).catch(() => {});
    // Then the batch remains unacknowledged
    expect((await biff.agentSessions.get.query({ id: review.id })).acknowledged).toBe(0);
  });

  test("retrying delivery uses the same host prompt identity", async () => {
    // Given feedback in a finished session, so a successful delivery terminates the bridge
    await comment();
    await biff.agentSessions.finish.mutate({ id: review.id });
    const prompts: FeedbackPrompt[] = [];
    // When admission succeeds but its response is lost, followed by retry
    for (let attempt = 0; attempt < 2; attempt++) {
      await forwardFeedback({
        session: review,
        signal: new AbortController().signal,
        read: () => biff.agentSessions.get.query({ id: review.id }),
        acknowledge: (version) => biff.agentSessions.acknowledge.mutate({ id: review.id, version }),
        deliver: async (prompt) => {
          prompts.push(prompt);
          if (attempt === 0) throw new Error("Response lost after admission");
        },
      }).catch(() => {});
    }
    // Then the host can deduplicate the retry by ID
    expect(prompts.map((prompt) => prompt.id)).toEqual([
      `msg_biff_${review.id}_1`,
      `msg_biff_${review.id}_1`,
    ]);
  });

  test("the bridge acknowledges only its admitted batch when more feedback arrives", async () => {
    // Given a batch ready for the host
    const posted = await comment();
    const controller = new AbortController();
    // When another user reply arrives during admission
    await forwardFeedback({
      session: review,
      signal: controller.signal,
      read: () => biff.agentSessions.get.query({ id: review.id }),
      acknowledge: (version) => biff.agentSessions.acknowledge.mutate({ id: review.id, version }),
      deliver: async () => {
        await userReply(posted.threads[0].id, "One more thing");
        controller.abort();
      },
    });
    // Then the next batch is still unacknowledged
    expect(await biff.agentSessions.get.query({ id: review.id })).toMatchObject({
      acknowledged: 1,
      humanChangeVersion: 2,
    });
  });

  test("attached collaboration uses working-copy revision navigation", async () => {
    // Given a working copy with an attached collaboration session
    const page = await browser.newPage();
    try {
      // When the link is opened
      await page.goto(
        `${uiOrigin}/workspaces/${review.snapshot.workingCopy.id}?review=${review.id}`,
      );
      // Then the shared working-copy revision picker is available
      await browserExpect(page.getByRole("combobox", { name: "Changes", exact: true })).toHaveValue(
        "all",
      );
    } finally {
      await page.close();
    }
  });

  test("completion in a working copy is shared with its attached collaboration session", async () => {
    // Given a working-copy review without collaboration attached
    const page = await browser.newPage();
    const workingCopy = `${uiOrigin}/workspaces/${review.snapshot.workingCopy.id}`;
    try {
      await page.goto(workingCopy);
      await page.locator("[data-biff-focused]").waitFor();
      await page.keyboard.press("Space");
      await browserExpect(page.getByLabel("Hunk review progress")).toHaveAttribute(
        "aria-valuetext",
        "1 of 1 hunks reviewed",
      );

      // When the same working copy is opened with collaboration attached
      await page.goto(`${workingCopy}?review=${review.id}`);

      // Then both entry points use the same durable completion
      await browserExpect(page.getByLabel("Hunk review progress")).toHaveAttribute(
        "aria-valuetext",
        "1 of 1 hunks reviewed",
      );
    } finally {
      await page.close();
    }
  });

  test("reloading collaboration picks up edits and preserves completion", async () => {
    // Given a reviewed edit in an attached collaboration session
    const page = await browser.newPage();
    try {
      await page.goto(
        `${uiOrigin}/workspaces/${review.snapshot.workingCopy.id}?review=${review.id}`,
      );
      await page.locator("[data-biff-focused]").waitFor();
      await page.keyboard.press("Space");
      await browserExpect(page.getByLabel("Hunk review progress")).toHaveAttribute(
        "aria-valuetext",
        "1 of 1 hunks reviewed",
      );

      // And another file is edited while the reviewed edit stays unchanged
      await writeFile(join(repo, "other.ts"), "export const other = true;\n");

      // When the browser tab is reloaded
      await page.reload();
      await browserExpect
        .poll(
          async () =>
            (await biff.agentSessions.get.query({ id: review.id })).snapshot.selected.commit_id,
        )
        .not.toBe(review.snapshot.selected.commit_id);
      const refreshed = await biff.agentSessions.get.query({ id: review.id });
      await page.getByTitle(refreshed.snapshot.selected.commit_id, { exact: true }).waitFor();
      // Reload keeps the original edit selected even when another file now needs review.
      await page.getByLabel("Current file").filter({ hasText: "example.ts" }).waitFor();

      // Then completion remains visible in the shared working-copy viewer
      await browserExpect(page.getByLabel("Hunk review progress")).toHaveAttribute(
        "aria-valuetext",
        "1 of 1 hunks reviewed",
      );
    } finally {
      await page.close();
    }
  });

  test("reviewing a local file persists all of its hunks across reload", async () => {
    // Given a local review with an unreviewed file
    await startReview(review.snapshot.workingCopy.id);
    const page = await browser.newPage();
    try {
      await page.goto(`${uiOrigin}/workspaces/${review.snapshot.workingCopy.id}`);
      await browserExpect(page.getByRole("button", { name: "File reviewed" })).toBeEnabled();

      // When the whole file is reviewed and the page reloads
      await page.getByRole("button", { name: "File reviewed" }).click();
      await browserExpect(page.getByLabel("Hunk review progress")).toHaveAttribute(
        "aria-valuetext",
        "1 of 1 hunks reviewed",
      );
      await page.reload();

      // Then every hunk remains reviewed
      await browserExpect(page.getByLabel("Hunk review progress")).toHaveAttribute(
        "aria-valuetext",
        "1 of 1 hunks reviewed",
      );
    } finally {
      await page.close();
    }
  });

  test("unmarking a reviewed file clears its hunk approvals", async () => {
    // Given a file completed through its individual hunk
    await startReview(review.snapshot.workingCopy.id);
    const page = await browser.newPage();
    try {
      await page.goto(`${uiOrigin}/workspaces/${review.snapshot.workingCopy.id}`);
      await page.locator("[data-biff-focused]").waitFor();
      await browserExpect(page.getByRole("button", { name: "File reviewed" })).toBeEnabled();
      await page.keyboard.press("Space");
      await browserExpect(page.getByRole("button", { name: "File reviewed" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );

      // When the file is marked unreviewed
      await page.getByRole("button", { name: "File reviewed" }).click();

      // Then its hunks need review again
      await browserExpect(page.getByLabel("Hunk review progress")).toHaveAttribute(
        "aria-valuetext",
        "0 of 1 hunks reviewed",
      );
    } finally {
      await page.close();
    }
  });

  test("ordinary bookmark sessions can save visibly local comments", async () => {
    // Given a bookmark review without an agent-session query parameter
    const page = await browser.newPage();
    try {
      await page.goto(`${uiOrigin}/workspaces/${review.snapshot.workingCopy.id}`);
      await page.locator("[data-biff-focused]").waitFor();

      // When a local inline comment is saved and the page reloads
      await page.locator("[data-biff-focused]").click();
      await page.keyboard.press("c");
      await page.getByRole("textbox", { name: "Inline comment" }).fill("Keep this note local.");
      await page.getByRole("button", { name: "Save locally", exact: true }).click();
      await browserExpect(page.getByRole("dialog")).toHaveCount(0);
      await page.reload();
      await page.getByRole("button", { name: "Local comments (1)", exact: true }).click();
      await page.getByRole("button", { name: "example.ts:1 · Open", exact: true }).click();

      // Then the saved thread explicitly says it has not been published
      await browserExpect(
        page.getByRole("dialog").getByText("Local", { exact: true }).first(),
      ).toBeVisible();
    } finally {
      await page.close();
    }
  });

  test("a local comment edit survives reloading the bookmark", async () => {
    // Given a saved local comment
    await comment("Original local note.");
    const page = await browser.newPage();
    try {
      await page.goto(`${uiOrigin}/workspaces/${review.snapshot.workingCopy.id}`);
      await page.getByRole("button", { name: "Local comments (1)", exact: true }).click();
      await page.getByRole("button", { name: "example.ts:1 · Open", exact: true }).click();

      // When the user edits it and reloads
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      await page
        .getByRole("textbox", { name: "Edit comment", exact: true })
        .fill("Updated local note.");
      await page.getByRole("button", { name: "Save changes", exact: true }).click();
      await page
        .getByRole("textbox", { name: "Edit comment", exact: true })
        .waitFor({ state: "detached" });
      await page.reload();
      await page.getByRole("button", { name: "Local comments (1)", exact: true }).click();

      // Then the saved thread contains the revised body
      await browserExpect(page.getByText("Updated local note.", { exact: true })).toBeVisible();
    } finally {
      await page.close();
    }
  });

  test("an agent-session comment can be deleted from its dialog", async () => {
    // Given a saved comment in an attached review
    await comment("Remove this note.");
    const page = await browser.newPage();
    try {
      await page.goto(
        `${uiOrigin}/workspaces/${review.snapshot.workingCopy.id}?review=${review.id}`,
      );
      await page.getByRole("button", { name: /^\d+ (unread )?comments? on line 1$/ }).click();

      // When the user deletes the comment
      await page.getByRole("button", { name: "Delete", exact: true }).click();
      await page.getByRole("dialog").waitFor({ state: "detached" });

      // Then the agent's saved discussion no longer contains the thread
      expect((await biff.agentSessions.get.query({ id: review.id })).threads).toEqual([]);
    } finally {
      await page.close();
    }
  });

  test.each(["working copy", "agent review"])(
    "%s places the comment overlay beside the focused line",
    async (view) => {
      // Given a multi-line working diff with room below the focused line for a composer
      await writeFile(
        join(repo, "example.ts"),
        Array.from({ length: 30 }, (_, i) => `export const value${i} = ${i};`).join("\n") + "\n",
      );
      await biff.agentSessions.refresh.mutate({ id: review.id });
      // This checks dialog placement, not spring timing; cached renders can reach it mid-animation.
      const page = await browser.newPage({
        viewport: { width: 1440, height: 1400 },
        reducedMotion: "reduce",
      });
      try {
        await page.goto(
          `${uiOrigin}/workspaces/${review.snapshot.workingCopy.id}${view === "agent review" ? `?review=${review.id}` : ""}`,
        );
        await browserExpect(page.locator("[data-biff-focused]")).toBeVisible();
        // And keyboard navigation has selected a line below the first diff row
        for (let i = 0; i < 8; i++) await page.keyboard.press("j");
        // The diff viewer can replace the focused row between Playwright finding it and measuring it.
        // The measurement is then null, so measure the new row.
        let line: { y: number; height: number } | null = null;
        await browserExpect
          .poll(async () => (line = await page.locator("[data-biff-focused]").boundingBox()))
          .not.toBeNull();

        // When the user opens a comment on that line
        await page.keyboard.press("c");
        await browserExpect(page.getByRole("dialog")).toBeVisible();
        const overlay = await page.getByRole("dialog").boundingBox();

        // Then the overlay starts just below the selected row instead of at a fixed page offset.
        // commentOverlayStyle leaves an 8px gap so the dialog never touches the source line.
        expect(overlay!.y).toBeCloseTo(line!.y + line!.height + 8, 0);
      } finally {
        await page.close();
      }
    },
  );
  test("the same conversation starts a new session for a new review", async () => {
    // Given an unfinished session with feedback on the old review
    await comment();

    // And the working copy's review has ended and been restarted
    await startReview(review.snapshot.workingCopy.id);

    // When the same conversation invokes Biff again
    const started = await biff.agentSessions.start.mutate({
      path: repo,
      agentSession: review.agentSession,
    });

    // Then the previous session is not resumed
    expect(started.id).not.toEqual(review.id);
  });

  test("a second invocation follows the new bookmark without carrying old threads", async () => {
    // Given an unfinished review on the first bookmark
    await runCommand(["jj", "bookmark", "create", "first-review", "-r", "@"], { cwd: repo });
    try {
      review = await biff.agentSessions.start.mutate({
        path: repo,
        bookmark: "first-review",
        agentSession: review.agentSession,
      });
      await comment();

      // And the conversation has moved on to a second bookmarked change
      await runCommand(["jj", "new"], { cwd: repo });
      await writeFile(join(repo, "example.ts"), "export const value = 3;\n");
      await runCommand(["jj", "bookmark", "create", "second-review", "-r", "@"], { cwd: repo });

      // When the same conversation invokes Biff again
      const started = await biff.agentSessions.start.mutate({
        path: repo,
        bookmark: "second-review",
        agentSession: review.agentSession,
      });

      // Then it opens the new bookmark with its own discussion
      expect(started).toMatchObject({ snapshot: { bookmark: "second-review" }, threads: [] });
    } finally {
      await runCommand(["jj", "bookmark", "delete", "first-review", "second-review"], {
        cwd: repo,
      });
    }
  });

  test("a background review releases its stream and catches up when shown again", async () => {
    // Given a collaborative review with an active event stream
    const page = await browser.newPage();
    try {
      const connected = page.waitForResponse((response) =>
        response.url().startsWith(`${uiOrigin}/api/trpc/agentSessions.updates`),
      );
      await page.goto(
        `${uiOrigin}/workspaces/${review.snapshot.workingCopy.id}?review=${review.id}`,
      );
      const stream = (await connected).request();

      // And the tab goes into the background, releasing the browser connection
      const disconnected = page.waitForEvent("requestfailed", (request) => request === stream);
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await disconnected;
      await comment();

      // When the reader returns to the tab
      await page.evaluate(() => {
        Reflect.deleteProperty(document, "visibilityState");
        document.dispatchEvent(new Event("visibilitychange"));
      });

      // Then the comment that arrived while away appears without reloading
      await browserExpect(
        page.getByRole("button", { name: "Local comments (1)", exact: true }),
      ).toBeVisible();
    } finally {
      await page.close();
    }
  });

  test("a saved diff opens before the event stream or working-copy refresh responds", async () => {
    // Given a collaborative review whose stream and working-copy capture are both held
    const page = await browser.newPage();
    const release = Promise.withResolvers<void>();
    const refreshing = Promise.withResolvers<void>();
    try {
      await page.route("**/api/trpc/agentSessions.updates**", async () => {
        await release.promise;
      });
      await page.route("**/api/trpc/agentSessions.refresh**", async () => {
        refreshing.resolve();
        await release.promise;
      });

      // When the reader follows a link to a line in the saved snapshot
      await page.goto(
        `${uiOrigin}/workspaces/${review.snapshot.workingCopy.id}/f/example.ts?review=${review.id}#R1`,
      );
      await refreshing.promise;

      // Then the requested line is readable without waiting for either request
      await browserExpect(
        page.locator('[data-line="1"]').filter({ hasText: "export const value = 2;" }),
      ).toBeVisible();
    } finally {
      release.resolve();
      await page.close();
    }
  });

  test("rerunning the same CLI reply posts it once", async () => {
    // Given an agent's CLI reply whose response was lost
    const posted = await comment();
    await cliReply(posted.threads[0].id, "Fixed the boundary");

    // When the agent runs the same command again
    await cliReply(posted.threads[0].id, "Fixed the boundary");

    // Then the thread holds the comment and one reply
    expect(
      (await biff.agentSessions.get.query({ id: review.id })).threads[0].messages.map(
        (message) => message.body,
      ),
    ).toEqual(["Please explain this value", "Fixed the boundary"]);
  });

  test("the reader can finish a comment after the agent moves the line", async () => {
    // Given a half-written comment on the added line
    const page = await browser.newPage();
    try {
      await openDraft(page);
      // When the agent inserts a line above it and the reader finishes the comment
      await writeFile(join(repo, "example.ts"), "// inserted\nexport const value = 2;\n");
      await biff.agentSessions.refresh.mutate({ id: review.id });
      await browserExpect(page.getByRole("dialog")).toHaveAccessibleDescription(
        "example.ts, line 2",
        { timeout: 3000 },
      );
      await page.keyboard.type(" this value?");
      await page.getByRole("button", { name: "Save locally" }).click();
      await page.getByRole("dialog").waitFor({ state: "detached" });
      // Then the agent receives the complete comment on the new line
      const session = await biff.agentSessions.get.query({ id: review.id });
      expect(session.threads).toMatchObject([
        { anchor: { line: 2, side: "RIGHT" }, messages: [{ body: "Why this value?" }] },
      ]);
    } finally {
      await page.close();
    }
  }, 15_000);

  test("the reader can move a draft when the agent replaces its code", async () => {
    // Given a draft whose original line disappeared
    const page = await browser.newPage();
    try {
      await openDraft(page);
      // And the new code occupies the same line number
      await writeFile(join(repo, "example.ts"), "export const replacement = 3;\n");
      review = await biff.agentSessions.refresh.mutate({ id: review.id });
      // And another thread already occupies the replacement line
      await comment("A different comment");
      await page.locator("[data-biff-comments]").waitFor({ state: "attached" });
      // When the reader chooses the replacement line
      await page.getByRole("button", { name: "Choose new line" }).click({ timeout: 3000 });
      await page.locator('[data-content] > [data-line-type="change-addition"]').click();
      await page.keyboard.press("c");
      // Then the draft is ready to finish at the chosen line
      await browserExpect(page.getByLabel("Inline comment")).toHaveValue("Why");
    } finally {
      await page.close();
    }
  }, 15_000);

  test("closing a moved draft keeps its text at the new location", async () => {
    // Given a draft that followed its code to line 2
    const page = await browser.newPage();
    try {
      await openDraft(page);
      await writeFile(join(repo, "example.ts"), "// inserted\nexport const value = 2;\n");
      await biff.agentSessions.refresh.mutate({ id: review.id });
      await browserExpect(page.getByRole("dialog")).toHaveAccessibleDescription(
        "example.ts, line 2",
      );
      // When the reader closes the dialog and opens it again at line 2
      await page.keyboard.press("Escape");
      await page
        .locator('[data-content] > [data-line="2"][data-line-type="change-addition"]')
        .click();
      await page.keyboard.press("c");
      // Then the draft reopens with its original text
      await browserExpect(page.getByLabel("Inline comment")).toHaveValue("Why");
    } finally {
      await page.close();
    }
  }, 15_000);

  test("a saved session comment follows its line in the gutter", async () => {
    // Given a comment saved before the agent's next edit
    const page = await browser.newPage();
    try {
      await openDraft(page);
      await page.getByRole("button", { name: "Save locally" }).click();
      await page.getByRole("dialog").waitFor({ state: "detached" });
      // When the agent moves the line
      await writeFile(join(repo, "example.ts"), "// inserted\nexport const value = 2;\n");
      await biff.agentSessions.refresh.mutate({ id: review.id });
      // Then the comment appears beside the code on line 2
      await browserExpect(page.getByRole("button", { name: /comments? on line 2$/ })).toBeVisible();
    } finally {
      await page.close();
    }
  }, 15_000);

  test("refreshing a session keeps focus in the File comments reply box", async () => {
    // Given the reader is replying inside the file's comments dialog
    const page = await browser.newPage();
    try {
      await comment();
      await page.goto(
        `${uiOrigin}/workspaces/${review.snapshot.workingCopy.id}?review=${review.id}`,
      );
      await page.getByRole("button", { name: /^File comments \(/ }).click();
      await page.locator(".file-comment-thread").click();
      const reply = page.getByLabel("Thread reply", { exact: true });
      await reply.fill("Why");
      // When the agent changes the snapshot in the middle of the reply
      await writeFile(join(repo, "example.ts"), "export const value = 3;\n");
      await biff.agentSessions.refresh.mutate({ id: review.id });
      await page.getByRole("status", { name: "Review update" }).waitFor();
      await page.keyboard.type(" again?");
      // Then typing continues in the same reply box
      await browserExpect(reply).toHaveValue("Why again?");
    } finally {
      await page.close();
    }
  }, 15_000);

  test("reopening an unmatched draft still requires a new location", async () => {
    // Given the agent replaces the line under an open draft
    const page = await browser.newPage();
    try {
      await openDraft(page);
      await writeFile(join(repo, "example.ts"), "export const replacement = 3;\n");
      await biff.agentSessions.refresh.mutate({ id: review.id });
      await page.getByRole("button", { name: "Choose new line" }).waitFor();
      // When the reader closes the dialog and opens a comment at the same coordinates
      await page.keyboard.press("Escape");
      await page.locator('[data-content] > [data-line-type="change-addition"]').click();
      await page.keyboard.press("c");
      // Then the reader must choose where to put the old draft
      await browserExpect(page.getByRole("button", { name: "Choose new line" })).toBeVisible();
    } finally {
      await page.close();
    }
  }, 15_000);

  test("Retry clears a draft that moved after a failed save", async () => {
    // Given a failed comment save
    const page = await browser.newPage();
    try {
      await openDraft(page);
      const held = await holdRequests(page, "review.createThread");
      await page.getByRole("button", { name: "Save locally" }).click();
      await held.waitForHeld(1);
      await held.fail("Try again");
      // And the agent moves the line before the reader retries
      await page.locator(".activity-failure").first().waitFor({ state: "attached" });
      await writeFile(join(repo, "example.ts"), "// inserted\nexport const value = 2;\n");
      await biff.agentSessions.refresh.mutate({ id: review.id });
      await browserExpect(page.getByRole("dialog")).toHaveAccessibleDescription(
        "example.ts, line 2",
      );
      // When the reader retries the original save
      await page
        .getByRole("button", { name: /Activity: .*attention/ })
        .first()
        .click({ timeout: 3000 });
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      await page.getByLabel("Inline comment").waitFor({ state: "detached" });
      // Then the browser no longer holds the submitted text as a draft
      expect(
        await page.evaluate(() =>
          Object.keys(localStorage).filter(
            (key) => key.startsWith("biff-local-comment:") && localStorage.getItem(key) === "Why",
          ),
        ),
      ).toEqual([]);
    } finally {
      await page.close();
    }
  }, 15_000);

  test("the CLI links a remote browser to the same local agent session", async () => {
    // Given a local daemon and a configured HTTPS browser origin
    const cli = new URL("../../src/cli/biff.ts", import.meta.url).pathname;
    const origin = "https://biff.example:8443";
    // When the CLI resumes the review with --no-open
    const output = await runCommand(
      [process.execPath, cli, "review", "start", "--no-open", "--session", review.agentSession],
      { cwd: repo, env: { BIFF_PORT: String(server.port), BIFF_BROWSER_ORIGIN: origin } },
    );
    // Then the HTTPS link preserves both the working copy and the session
    expect(JSON.parse(output).url).toBe(
      `${origin}/workspaces/${review.snapshot.workingCopy.id}?review=${review.id}`,
    );
  });

  test("the CLI starts a session for the OpenCode conversation that runs it", async () => {
    // Given an agent's shell in an OpenCode conversation
    const env = { BIFF_PORT: String(server.port), OPENCODE_SESSION_ID: "ses_author" };
    // When the agent starts a review without naming its conversation
    const cli = new URL("../../src/cli/biff.ts", import.meta.url).pathname;
    const output = await runCommand([process.execPath, cli, "review", "start", "--no-open"], {
      cwd: repo,
      env,
    });
    // Then the plugin can match the session to that conversation
    expect(JSON.parse(output).agentSession).toEqual("opencode:ses_author");
  });

  test("the CLI prints only the session's ID and the PR's links when an agent attaches", async () => {
    // Given a PR open from the working copy's bookmark
    const head = review.snapshot.selected.commit_id;
    await runCommand(["jj", "bookmark", "create", "feature", "-r", head], { cwd: repo });
    github.open("example/project/12", { head, headRef: "feature" });
    // When the agent attaches to it
    const cli = new URL("../../src/cli/biff.ts", import.meta.url).pathname;
    const url = "https://github.com/example/project/pull/12";
    const output = await runCommand(
      [process.execPath, cli, "review", "start", "--no-open", "--pr", url],
      {
        cwd: repo,
        env: {
          BIFF_PORT: String(server.port),
          BIFF_BROWSER_ORIGIN: "https://biff.example",
          OPENCODE_SESSION_ID: "ses_author",
        },
      },
    );
    // Then the output has the session's ID and links to the PR's pages, without the patch
    expect(JSON.parse(output)).toEqual({
      id: expect.any(String),
      url: "https://biff.example/pr/example/project/12",
      mobileUrl: "https://biff.example/mobile/pr/example/project/12",
    });
  });

  test("editing a matching file at @- changes only the JJ working copy", async () => {
    // Given example.ts matches the parent, even if the bookmark test advanced @
    await runCommand(["jj", "restore", "--from", "@-", "example.ts"], { cwd: repo });
    const original = await readFile(join(repo, "example.ts"), "utf8");
    const page = await browser.newPage();
    try {
      // When the reader comments out the line while reviewing @-
      await startFileEdit(page, "?rev=@-");
      await commentOutLine(page);
      const saved = page.waitForResponse("**/api/trpc/workingCopies.writeFile*");
      await page.keyboard.press("Control+s");
      await saved;
      // Then JJ sees the original line in @- and the edited line on disk
      const diff = await runCommand(["jj", "diff", "--git", "-r", "@", "example.ts"], {
        cwd: repo,
      });
      expect(diff).toEndWith(`-${original}+// ${original}`);
    } finally {
      await page.close();
    }
  }, 15_000);

  test("editing at @- warns the reader when the file differs from the working copy", async () => {
    // Given the file on disk differs from the version in @-
    await writeFile(join(repo, "example.ts"), "export const value = 3;\n");
    const page = await browser.newPage();
    try {
      // When the reader tries to edit the parent revision
      await startFileEdit(page, "?rev=@-");
      // Then the warning appears in place of the editor
      await page.getByRole("alert").filter({ hasText: "differs from the working copy" }).waitFor();
      await browserExpect(page.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
    } finally {
      await page.close();
    }
  }, 15_000);

  test("editing a live JJ agent review saves the reader's text to disk", async () => {
    // Given the reader opens the agent's live review
    const page = await browser.newPage();
    try {
      await startFileEdit(page, `?review=${review.id}`);
      // When the reader comments out the line and saves
      await commentOutLine(page);
      await page.keyboard.press("Control+s");
      // Then the agent's working copy contains the edit
      await browserExpect
        .poll(() => readFile(join(repo, "example.ts"), "utf8"))
        .toBe("// export const value = 2;\n");
    } finally {
      await page.close();
    }
  }, 15_000);

  test("the reader can resolve a file edit conflict after returning to the review", async () => {
    // Given a change in @ even if an earlier test moved the parent to value 2
    await writeFile(join(repo, "example.ts"), "export const value = 4;\n");
    const page = await browser.newPage();
    try {
      // And the reader saves an edit while the write is still in flight
      await startFileEdit(page, "?rev=@");
      await commentOutLine(page);
      const held = await holdRequests(page, "workingCopies.writeFile");
      await page.keyboard.press("Control+s");
      await held.waitForHeld(1);
      // And the reader leaves the review before the write reaches the server
      await page.getByRole("button", { name: "Biff menu" }).click();
      await page.getByRole("link", { name: "Working Copies" }).click();
      await page.waitForURL("**/workspaces");
      // And another edit on disk causes the write to fail while the reader is away
      await writeFile(join(repo, "example.ts"), "export const value = 3;\n");
      await held.release();
      await page.locator(".activity-failure").first().waitFor({ state: "attached" });
      // When the reader goes Back and chooses their original edit
      await page.goBack();
      await page.getByRole("button", { name: "Overwrite it with your edit" }).click();
      // Then the saved file contains the reader's text from before navigation
      await browserExpect
        .poll(() => readFile(join(repo, "example.ts"), "utf8"))
        .toBe("// export const value = 4;\n");
    } finally {
      await page.close();
    }
  }, 15_000);

  test("updating a stale JJ workspace retries the review", async () => {
    // Given a registered workspace with a file in its first commit
    const cwd = await mkdtemp(join(directory, "stale-"));
    await runCommand(["jj", "git", "init"], { cwd });
    await writeFile(join(cwd, "example.ts"), "export const value = 1;\n");
    await runCommand(["jj", "new"], { cwd });
    const copy = await workingCopies.add(cwd);
    // And JJ moved the workspace to an empty tree without updating the files
    await runCommand(["jj", "new", "root()", "--ignore-working-copy"], { cwd });
    const page = await browser.newPage();
    try {
      await page.goto(`${uiOrigin}/workspaces/${copy.id}`);
      await page
        .getByRole("alert")
        .filter({ hasText: "working copy is stale" })
        .waitFor({ timeout: 3000 });
      // When the reader asks Biff to update the workspace
      page.once("dialog", (dialog) => void dialog.accept());
      await page.getByRole("button", { name: "Update workspace and retry" }).click();
      // Then the new empty diff replaces the error
      await browserExpect(page.getByRole("heading", { name: "No changes" })).toBeVisible();
    } finally {
      await page.close();
    }
  }, 15_000);

  test("Ctrl+S saves an open edit without changing the finished review", async () => {
    // Given the agent finishes while the reader edits the working copy
    const page = await browser.newPage();
    try {
      await finishWhileEditing(page);
      // When the reader explicitly saves the open edit
      await page.keyboard.press("Control+s");
      // Then the edit reaches disk while the finished diff stays pinned and read-only
      await browserExpect
        .poll(() => readFile(join(repo, "example.ts"), "utf8"))
        .toBe("// export const value = 2;\n");
      await page
        .locator('[data-content] > [data-line-type="change-addition"]')
        .filter({ hasText: /^export const value = 2;/ })
        .waitFor();
      await page.getByRole("button", { name: "Edit file" }).waitFor({ state: "detached" });
    } finally {
      await page.close();
    }
  }, 15_000);

  test("Space cannot approve a hunk while the file editor is loading", async () => {
    // Given the reader pressed e and the working copy has not answered yet
    const page = await browser.newPage();
    try {
      const held = await holdFileEdit(page);
      // When the reader presses Space before the editor opens
      await page.keyboard.press("Space");
      await held.release();
      await page.locator('[data-content][contenteditable="true"]').waitFor();
      // Then the hunk still needs review
      await browserExpect(page.getByLabel("Hunk review progress")).toHaveAttribute(
        "aria-valuetext",
        "0 of 1 hunks reviewed",
      );
    } finally {
      await page.close();
    }
  }, 15_000);

  test("editing a file on a touch screen keeps the file controls available", async () => {
    // Given a reader on an iPad mini in portrait
    await writeFile(join(repo, "example.ts"), "export const value = 4;\n");
    const page = await browser.newPage({
      viewport: { width: 744, height: 1133 },
      hasTouch: true,
      isMobile: true,
    });
    page.setDefaultTimeout(3000);
    try {
      await page.goto(`${uiOrigin}/workspaces/${review.snapshot.workingCopy.id}?rev=@`);
      // When they tap Edit file
      await page.getByRole("button", { name: "Edit file" }).tap();
      await page.locator('[data-content][contenteditable="true"]').waitFor();
      await page.getByRole("button", { name: "More file controls" }).tap();
      // Then the top bar's menu offers the file controls
      await browserExpect(page.getByRole("button", { name: "Find in review" })).toBeVisible();
    } finally {
      await page.close();
    }
  }, 15_000);

  test("Escape cancels a file edit while the file editor is loading", async () => {
    // Given the reader pressed e and the working copy has not answered yet
    const page = await browser.newPage();
    try {
      const held = await holdFileEdit(page);
      // When the reader cancels before the file arrives
      await page.keyboard.press("Escape");
      const response = page.waitForResponse("**/api/trpc/workingCopies.file*");
      await held.release();
      await (await response).finished();
      // Let the browser render the response before checking that the editor stayed closed.
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );
      // Then the reader can still start a new edit
      await browserExpect(page.getByRole("button", { name: "Edit file" })).toBeEnabled();
    } finally {
      await page.close();
    }
  }, 15_000);

  test("typing on a context line keeps it in place when its deletion strip appears", async () => {
    // Given a scrollable file with a change every five lines and unchanged line 78 in the middle
    const cwd = await mkdtemp(join(directory, "anchor-"));
    await runCommand(["jj", "git", "init"], { cwd });
    const lines = Array.from({ length: 160 }, (_, index) => `const value${index + 1} = 1;\n`);
    await writeFile(join(cwd, "example.ts"), lines.join(""));
    await runCommand(["jj", "new"], { cwd });
    for (let i = 4; i < lines.length; i += 5) lines[i] = lines[i].replace("= 1", "= 2");
    await writeFile(join(cwd, "example.ts"), lines.join(""));
    const copy = await workingCopies.add(cwd);
    const page = await browser.newPage();
    try {
      // And the reader starts editing line 78
      await page.goto(`${uiOrigin}/workspaces/${copy.id}/f/example.ts?rev=@#R78`);
      await page.locator('[data-biff-focused][data-line="78"]').waitFor();
      await page.keyboard.press("e");
      await browserExpect(page.locator('[data-content][contenteditable="true"]')).toBeFocused();
      const row = page.locator(
        '[data-content] > [data-line="78"]:not([data-line-type="change-deletion"])',
      );
      const top = await row.evaluate((el) => el.getBoundingClientRect().top);
      // When Pierre replaces the context row with a deletion and an addition
      await page.keyboard.type("// ");
      await page
        .locator('[data-content] > [data-line="78"][data-line-type="change-addition"]')
        .waitFor();
      // Then the new line stays where the reader was typing
      await browserExpect
        .poll(() => row.evaluate((el) => el.getBoundingClientRect().top))
        .toBeCloseTo(top, 0);
    } finally {
      await page.close();
    }
  }, 15_000);

  test("deleted line numbers stay hidden in their strip while the reader edits", async () => {
    // Given a working copy that replaces the file's only line
    const page = await browser.newPage();
    try {
      // When the reader starts editing the file
      await editNewWorkingCopy(page, "const value = 1;\n", "const value = 2;\n");
      // Then the strip for the deleted line is there
      const strip = page.locator('[data-column-number="1"][data-line-type="change-deletion"]');
      await browserExpect(strip).toHaveCSS("height", "10px");
      // And it doesn't show the line's number
      await browserExpect(strip.locator("[data-line-number-content]")).toBeHidden();
    } finally {
      await page.close();
    }
  }, 15_000);

  test("the number beside the caret stands out from other added lines", async () => {
    // Given a working copy with two added lines
    const page = await browser.newPage();
    try {
      // When the reader starts editing line 1
      await editNewWorkingCopy(page, "", "const value = 1;\nconst next = 2;\n");
      const number = page.locator('[data-column-number="1"][data-line-type="change-addition"]');
      await browserExpect(number).toHaveAttribute("data-editor-active-line");
      // Then its number has a different color than the number of line 2
      const other = page.locator('[data-column-number="2"][data-line-type="change-addition"]');
      const color = await other.evaluate((cell) => getComputedStyle(cell).color);
      await browserExpect(number).not.toHaveCSS("color", color);
    } finally {
      await page.close();
    }
  }, 15_000);

  test("Ctrl+Z can undo a save made after the agent finished", async () => {
    // Given the agent finishes while the reader edits the working copy
    const page = await browser.newPage();
    try {
      await finishWhileEditing(page);
      // And Biff has saved the edit to disk
      await page.keyboard.press("Control+s");
      await page
        .getByText("Undo the last saved file edit", { exact: true })
        .waitFor({ state: "attached" });
      // When the reader undoes the save
      await page.keyboard.press("Control+z");
      // Then the working copy has the original text
      await browserExpect
        .poll(() => readFile(join(repo, "example.ts"), "utf8"))
        .toBe("export const value = 2;\n");
    } finally {
      await page.close();
    }
  }, 15_000);

  test("ArrowLeft cannot leave the review while the file editor is loading", async () => {
    // Given the reader has a previous page in their history and is waiting for the editor
    const page = await browser.newPage();
    try {
      await page.goto(`${uiOrigin}/workspaces`);
      const held = await holdFileEdit(page);
      // When the reader presses the left arrow before the file arrives
      await page.keyboard.press("ArrowLeft");
      await held.release();
      // Then the editor takes focus in this review
      await browserExpect(page.locator('[data-content][contenteditable="true"]')).toBeFocused();
    } finally {
      await page.close();
    }
  }, 15_000);

  test("a pending save cannot move the cursor in a different review of the same file", async () => {
    // Given two reviews of the same two-line file
    await writeFile(join(repo, "example.ts"), "const a = 1;\nconst b = 2;\n");
    await biff.agentSessions.refresh.mutate({ id: review.id });
    const page = await browser.newPage();
    try {
      // And a save on line 1 is still in flight
      const held = await holdRequests(page, "workingCopies.writeFile");
      await startFileEdit(page, "/f/example.ts?rev=@#R1");
      await commentOutLine(page);
      await page.keyboard.press("Control+s");
      await held.waitForHeld(1);
      // When the reader follows a link to line 2 in the agent's review
      await page.evaluate((id) => history.pushState(null, "", `?review=${id}#R2`), review.id);
      await page.getByText("Agent connected", { exact: true }).waitFor();
      // Then the link decides where the cursor lands
      await browserExpect(page.locator("[data-biff-focused]")).toHaveAttribute("data-line", "2");
      await held.release();
    } finally {
      await page.close();
    }
  }, 15_000);

  test("biff review wait reconnects after a missed health check without starting a daemon", async () => {
    // Given a review with feedback waiting for the agent
    const session = await comment();
    // And the service returns 503 on the first health check during a restart
    const api = createApi(services);
    let restarting = true;
    const restartingServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        if (restarting) {
          restarting = false;
          return new Response(null, { status: 503 });
        }
        return api(request);
      },
    });
    try {
      // And BIFF_DATA_DIR points to a file, so starting a daemon would fail
      const env = {
        BIFF_PORT: String(restartingServer.port),
        BIFF_DATA_DIR: join(repo, "example.ts"),
      };
      // When the agent polls for feedback
      const cli = new URL("../../src/cli/biff.ts", import.meta.url).pathname;
      const output = await runCommand([process.execPath, cli, "review", "wait", review.id], {
        env,
      });
      // Then the original service delivers the pending feedback
      expect(JSON.parse(output).threads).toEqual(session.threads);
    } finally {
      await restartingServer.stop(true);
    }
  });

  test("biff review start asks the agent to retry when the service stops responding", async () => {
    // Given a service that accepts connections but never answers a health check
    const stalled = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Promise<Response>(() => {}),
    });
    const cli = new URL("../../src/cli/biff.ts", import.meta.url).pathname;
    try {
      // And BIFF_DATA_DIR points to a file, so starting a daemon would fail
      const env = {
        ...process.env,
        BIFF_PORT: String(stalled.port),
        BIFF_DATA_DIR: join(repo, "example.ts"),
      };
      // When the agent starts a review
      const child = Bun.spawn([process.execPath, cli, "review", "start", "--no-open"], {
        cwd: repo,
        env,
        stderr: "pipe",
        timeout: 8000,
      });
      // Then the CLI reports the outage instead of trying to start a replacement daemon
      expect((await new Response(child.stderr).text()).trim()).toBe(
        `biff: No Biff service responded on port ${stalled.port}. Do not start a daemon. Retry when the service is available.`,
      );
    } finally {
      await stalled.stop(true);
    }
  }, 10_000);

  /** Wait for the finished snapshot with the reader's edit still open. */
  async function finishWhileEditing(page: Page) {
    await startFileEdit(page, `?review=${review.id}`);
    await commentOutLine(page);
    await biff.agentSessions.finish.mutate({ id: review.id });
    await page.getByText("Finished", { exact: true }).waitFor();
    await page.locator('[data-content][contenteditable="true"]:focus').waitFor();
  }

  /** Pause the file request so the reader can press shortcuts while the editor loads. */
  async function holdFileEdit(page: Page) {
    // Keep a change in @ even when an earlier test advanced the parent to value 2.
    await writeFile(join(repo, "example.ts"), "export const value = 4;\n");
    const held = await holdRequests(page, "workingCopies.file");
    await startFileEdit(page, "?rev=@");
    await held.waitForHeld(1);
    return held;
  }

  /**
   * Start editing `example.ts` in a new repository, whose working copy changes it from `before` to
   * `after`. Other tests commit to the shared repository, so its diff depends on which ones ran.
   */
  async function editNewWorkingCopy(page: Page, before: string, after: string) {
    const cwd = await mkdtemp(join(directory, "edit-"));
    await runCommand(["jj", "git", "init"], { cwd });
    await writeFile(join(cwd, "example.ts"), before);
    await runCommand(["jj", "new"], { cwd });
    await writeFile(join(cwd, "example.ts"), after);
    const copy = await workingCopies.add(cwd);
    await page.goto(`${uiOrigin}/workspaces/${copy.id}?rev=@`);
    await page.locator("[data-biff-focused]").first().waitFor();
    await page.keyboard.press("e");
    await browserExpect(page.locator('[data-content][contenteditable="true"]')).toBeFocused();
  }

  /** Ask to edit the focused line once the requested JJ diff is visible. */
  async function startFileEdit(page: Page, query: string) {
    page.setDefaultTimeout(3000);
    await page.goto(`${uiOrigin}/workspaces/${review.snapshot.workingCopy.id}${query}`);
    await page.locator("[data-biff-focused]").first().waitFor();
    await page.keyboard.press("e");
  }

  /** Wait for the editor to take focus before typing the comment prefix. */
  async function commentOutLine(page: Page) {
    await browserExpect(page.locator('[data-content][contenteditable="true"]')).toBeFocused();
    await page.keyboard.type("// ");
  }

  /** Start a comment on the new version of example.ts, with the caret after the first word. */
  async function openDraft(page: Page) {
    // Hold the page's first refresh, so the page keeps showing the agent's edits at once. After that
    // refresh, an edit waits for the reader to load it, and the code under the draft wouldn't move.
    await holdRequests(page, "agentSessions.refresh");
    await page.goto(`${uiOrigin}/workspaces/${review.snapshot.workingCopy.id}?review=${review.id}`);
    await page.locator('[data-content] > [data-line-type="change-addition"]').click();
    await page.keyboard.press("c");
    await page.getByLabel("Inline comment").fill("Why");
  }
});
