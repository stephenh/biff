import type { Database } from "bun:sqlite";
import { runActive, type AgentRun } from "../../shared/discussions/discussion";

/** Row order breaks ties when a retry starts in the same millisecond as the previous attempt. */
export function queryLatestRun(db: Database, threadId: string): AgentRun | undefined {
  const row = db
    .query<
      Pick<AgentRun, "id" | "questionId" | "status"> & {
        error: string | null;
        answerId: string | null;
      },
      [string]
    >(
      `SELECT id,question_id AS questionId,status,answer_id AS answerId,error FROM agent_runs
     WHERE thread_id=? ORDER BY rowid DESC LIMIT 1`,
    )
    .get(threadId);
  if (!row) return;
  return {
    id: row.id,
    questionId: row.questionId,
    status: row.status,
    ...(row.answerId ? { answerId: row.answerId } : {}),
    ...(row.error ? { error: row.error } : {}),
  };
}

/** Save the run in the same transaction as its question or answer. */
export function upsertAgentRun(db: Database, threadId: string, run: AgentRun): void {
  const now = Date.now();
  db.query(`INSERT INTO agent_runs (id,thread_id,question_id,answer_id,status,error,created_at_ms,finished_at_ms)
    VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,
    answer_id=excluded.answer_id,error=excluded.error,finished_at_ms=excluded.finished_at_ms
    WHERE agent_runs.finished_at_ms IS NULL`).run(
    run.id,
    threadId,
    run.questionId,
    run.answerId ?? null,
    run.status,
    run.error ?? null,
    now,
    runActive(run) ? null : now,
  );
}

/** Never silently spend another turn after the daemon lost contact with Claude. */
export function updateInterruptedRuns(db: Database): void {
  db.query(
    "UPDATE agent_runs SET status='interrupted',finished_at_ms=? WHERE finished_at_ms IS NULL",
  ).run(Date.now());
}
