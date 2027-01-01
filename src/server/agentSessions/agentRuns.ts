import {
  runActive,
  type AgentRun,
  type Discussion,
  type ReviewThread,
} from "../../shared/discussions/discussion";
import { errorMessage } from "../../shared/errors";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import {
  prepareThread,
  type NewThread,
  type ThreadSources,
} from "../discussions/discussionActions";
import {
  editVersion,
  updateDiscussion,
  type StoredDiscussion,
} from "../discussions/discussionThreads";
import { hasSubmittedMessage, newMessage } from "../discussions/reviewMessages";
import type { PullRequestRef } from "../../shared/reviews/reviews";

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
    private sources: ThreadSources,
    public execute: ExecuteTurn,
  ) {}

  /** Start a private conversation about the reader's selection in a PR. */
  async ask(input: NewThread & { pr: PullRequestRef; submissionId: string }): Promise<Discussion> {
    const { pr, submissionId } = input;
    const source = { ...pr, alias: reviewAlias(pr) };
    const prepared = await prepareThread(this.sources, source, input, "insight");
    if ("saved" in prepared) return prepared.saved;
    return this.enqueue(pr, (discussion) => {
      const thread = prepared.append(discussion);
      if (!thread) return;
      thread.insightKind = "question";
      return { thread, questionId: submissionId };
    });
  }

  /** Reopen the conversation for a follow-up once the previous attempt has finished. */
  reply(input: {
    pr: PullRequestRef;
    threadId: string;
    body: string;
    submissionId: string;
  }): Promise<Discussion> {
    const { pr, threadId, body, submissionId } = input;
    return this.enqueue(pr, (discussion) => {
      const thread = discussion.threads.find((entry) => entry.id === threadId);
      if (thread?.kind !== "insight") throw new Error("AI thread not found.");
      if (hasSubmittedMessage(discussion.threads, submissionId, thread)) return;
      if (thread.run && runActive(thread.run))
        throw new Error("Wait for this answer or cancel it first.");
      thread.messages.push(newMessage("user", body, editVersion(discussion), submissionId));
      thread.resolved = false;
      return { thread, questionId: submissionId };
    });
  }

  /** Retry a failed, cancelled or interrupted attempt only if it is still the latest one. */
  retry(pr: PullRequestRef, threadId: string, runId: string): Promise<Discussion> {
    return this.enqueue(pr, (discussion) => {
      const thread = discussion.threads.find((entry) => entry.id === threadId);
      if (thread?.run?.id !== runId) return;
      if (runActive(thread.run) || thread.run.status === "completed")
        throw new Error("This run cannot be retried.");
      return { thread, questionId: thread.run.questionId };
    });
  }

  /** Cancel a specific attempt. A stale tab cannot stop its replacement. */
  cancel(pr: PullRequestRef, threadId: string, runId: string): Promise<Discussion> {
    return updateDiscussion(this.sources.storage, reviewAlias(pr), (discussion) => {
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

  /** Save the queued attempt with its question and start work only after the transaction commits. */
  private async enqueue(
    pr: PullRequestRef,
    change: (
      discussion: StoredDiscussion,
    ) => { thread: ReviewThread; questionId: string } | undefined,
  ): Promise<Discussion> {
    let queued: { thread: ReviewThread; id: string } | undefined;
    const discussion = await updateDiscussion(this.sources.storage, reviewAlias(pr), (current) => {
      const question = change(current);
      // A duplicate submission or stale retry must never schedule the existing run again.
      if (!question) return;
      const { thread, questionId } = question;
      const id = crypto.randomUUID();
      thread.run = { id, questionId, status: "queued" };
      queued = { thread, id };
    });

    if (queued) {
      const { thread, id } = queued;
      this.queued.set(id, () => this.run(pr, thread, id));
      this.pump();
    }
    return discussion;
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
    const storage = this.sources.storage;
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
