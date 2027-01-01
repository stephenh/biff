import { perStorage, type Storage } from "../database/storage";
import type { ReconciliationStatus } from "../../shared/reviews/reconciliation";

interface Job {
  status: ReconciliationStatus;
  work: (report: ReconciliationReporter) => Promise<void>;
  shared: ReturnType<typeof Promise.withResolvers<void>>;
  done: Promise<void>;
}
export interface ReconciliationReporter {
  /**
   * Say that the threads have moved, so reads that wait for `waitForReviewState` can answer.
   *
   * It resolves once the job that this one replaced has ended. Classify hunks only after that.
   */
  sharedReady(): Promise<void>;
  running(path: string): void;
  ready(path: string): void;
}
const jobs = perStorage(() => new Map<string, Job>());

/**
 * Start the reconciliation job for a review's comparison, or return the one already running for it.
 *
 * A job for a new head or base replaces the old one. It moves the threads at once, because the reader
 * waits for that. It classifies the hunks only after the old job ends, so old work can't finish over
 * the new comparison's results; see `sharedReady`.
 */
export function startReviewReconciliation(
  storage: Storage,
  alias: string,
  comparison: Pick<ReconciliationStatus, "head" | "base">,
  paths: string[],
  work: Job["work"],
): ReconciliationStatus {
  const entries = jobs(storage);
  const previous = entries.get(alias);
  if (
    previous &&
    previous.status.head === comparison.head &&
    previous.status.base === comparison.base
  )
    return previous.status;
  const job: Job = {
    status: {
      ...comparison,
      state: "running",
      files: Object.fromEntries(paths.map((path) => [path, "pending"])),
    },
    work,
    shared: Promise.withResolvers<void>(),
    done: Promise.resolve(),
  };
  entries.set(alias, job);
  run(job, previous?.done);
  return job.status;
}

/** The alias's current job status, or undefined when none started. Reading starts nothing. */
export function reviewReconciliation(
  storage: Storage,
  alias: string,
): ReconciliationStatus | undefined {
  return jobs(storage).get(alias)?.status;
}

/**
 * Wait until the job has moved the thread attachments, which reads of approvals, follow-ups and
 * comments need. It doesn't wait for hunk classification, which can need every file's source.
 */
export async function waitForReviewState(storage: Storage, alias: string): Promise<void> {
  await jobs(storage).get(alias)?.shared.promise;
}

/**
 * Wait until the whole job has finished, including hunk classification; throw when it failed.
 *
 * Marking a hunk seen needs it, because the hunk must be in the comparison the job recorded.
 */
export async function waitForReviewComparison(storage: Storage, alias: string): Promise<void> {
  const job = jobs(storage).get(alias);
  await job?.done;
  if (job?.status.state === "failed")
    throw new Error(job.status.error ?? "Could not prepare the review comparison");
}

/**
 * Forget the alias's last job if it failed. Call this once a later sync has saved the diff.
 *
 * Otherwise `waitForReviewState` would keep throwing that job's error.
 */
export function forgetFailedReconciliation(storage: Storage, alias: string): void {
  if (reviewReconciliation(storage, alias)?.state === "failed") jobs(storage).delete(alias);
}

/** Wait for every job to end, failed ones included, so the database can close. */
export async function settleReviewReconciliations(storage: Storage): Promise<void> {
  await Promise.all([...jobs(storage).values()].map((job) => job.done));
}

/** Run a failed job again, keeping the files it already finished. The reader's Retry calls this. */
export function retryReviewReconciliation(
  storage: Storage,
  alias: string,
): ReconciliationStatus | undefined {
  const job = jobs(storage).get(alias);
  if (job?.status.state === "failed") {
    job.shared = Promise.withResolvers<void>();
    job.status = {
      ...job.status,
      state: "running",
      error: undefined,
      files: Object.fromEntries(
        Object.entries(job.status.files).map((entry) => [
          entry[0],
          entry[1] === "ready" ? "ready" : "pending",
        ]),
      ),
    };
    run(job, job.done);
  }
  return job?.status;
}

/**
 * Run a job, and record its progress and any failure in its status.
 *
 * `previous` is the end of the job that it replaced. On Retry, it's the end of its own failed run.
 */
function run(job: Job, previous?: Promise<void>) {
  void job.shared.promise.catch(() => {});
  job.done = Promise.resolve().then(async () => {
    try {
      await job.work({
        sharedReady: async () => {
          job.shared.resolve();
          await previous;
        },
        running: (path) => {
          if (job.status.files[path] !== "ready") job.status.files[path] = "running";
        },
        ready: (path) => {
          job.status.files[path] = "ready";
        },
      });
      job.shared.resolve();
      for (const path of Object.keys(job.status.files)) job.status.files[path] = "ready";
      job.status.state = "ready";
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      job.status.state = "failed";
      job.status.error = error.message;
      for (const path of Object.keys(job.status.files))
        if (job.status.files[path] !== "ready") job.status.files[path] = "failed";
      job.shared.reject(error);
    } finally {
      // If this job failed before `sharedReady`, the old one can still be running. Shutdown and Retry wait
      // for `done`, so it covers both.
      await previous;
    }
  });
}
