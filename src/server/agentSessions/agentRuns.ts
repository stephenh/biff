import {
  runActive,
  type AgentRun,
  type Discussion,
  type ReviewThread,
} from "../../shared/discussions/discussion";
import { errorMessage } from "../../shared/errors";
import { reviewAlias } from "../../shared/reviewAlias";
import type { Storage } from "../database/storage";
import { editVersion, newMessage, updateDiscussion } from "../discussions/discussionThreads";
import type { PullRequestRef } from "../trpc/refs";

export interface AgentTurn {
  pr: PullRequestRef;
  thread: ReviewThread;
  signal: AbortSignal;
  ready(): Promise<void>;
}

export type ExecuteTurn = (turn: AgentTurn) => Promise<{ body: string }>;

/** Run at most two CLI processes concurrently so a burst of questions cannot exhaust the host. */
export class AgentRuns {
  private active = new Map<string, AbortController>();
  private queued = new Map<string, () => Promise<void>>();
  private workers = new Set<Promise<void>>();

  constructor(
    private storage: Storage,
    public execute: ExecuteTurn,
  ) {}

  /** Only the request which created this run can enqueue it, even after a lost response. */
  start(pr: PullRequestRef, discussion: Discussion, runId: string): void {
    const thread = discussion.threads.find((entry) => entry.run?.id === runId);
    if (!thread) return;
    this.queued.set(runId, () => this.run(pr, thread, runId));
    this.pump();
  }

  /** Cancel a specific attempt. A stale tab cannot stop its replacement. */
  cancel(pr: PullRequestRef, threadId: string, runId: string): Promise<Discussion> {
    return updateDiscussion(this.storage, reviewAlias(pr), (discussion) => {
      const thread = discussion.threads.find((entry) => entry.id === threadId);
      if (thread?.run?.id !== runId || !runActive(thread.run)) return;
      thread.run.status = "cancelled";
      this.queued.delete(runId);
      this.active.get(runId)?.abort();
    });
  }

  /** On shutdown, unfinished turns remain retryable after startup. */
  async stop(): Promise<void> {
    this.queued.clear();
    for (const controller of this.active.values()) controller.abort();
    await this.drain();
  }

  /** Wait for every turn, including those waiting for a free slot. */
  async drain(): Promise<void> {
    while (this.workers.size) await Promise.all(this.workers);
  }

  private pump(): void {
    const next = this.queued.entries().next().value;
    if (!next || this.workers.size >= 2) return;
    const [id, work] = next;
    this.queued.delete(id);
    const worker = work()
      .catch((error) => console.error("Could not save AI run", error))
      .finally(() => {
        this.active.delete(id);
        this.workers.delete(worker);
        this.pump();
      });
    this.workers.add(worker);
  }

  /**
   * Publish progress through the existing discussion stream.
   *
   * Re-read by PR alias on every write, since linking a working copy can merge reviews mid-turn.
   * Cancellation wins over late output, including a process that ignored its termination signal.
   */
  private async run(pr: PullRequestRef, thread: ReviewThread, id: string): Promise<void> {
    const controller = new AbortController();
    this.active.set(id, controller);
    const signal = controller.signal;
    const storage = this.storage;
    try {
      await save("preparing");
      signal.throwIfAborted();
      const answer = await this.execute({ pr, thread, signal, ready: () => save("running") });
      await save("completed", answer.body);
    } catch (cause) {
      if (!signal.aborted) await save("failed", undefined, errorMessage(cause));
    }

    /** When Claude answers, save the message and mark the run complete in one transaction. */
    async function save(status: AgentRun["status"], body?: string, error?: string) {
      if (signal.aborted) return;
      await updateDiscussion(storage, reviewAlias(pr), (discussion) => {
        const current = discussion.threads.find((entry) => entry.id === thread.id);
        if (current?.run?.id !== id || !runActive(current.run)) {
          // Cancellation can commit before the queued worker registers its controller.
          controller.abort();
          return;
        }
        current.run.status = status;
        if (error) current.run.error = error;
        if (body) {
          const message = newMessage("agent", body, editVersion(discussion));
          current.messages.push(message);
          current.run.answerId = message.id;
        }
      });
    }
  }
}
