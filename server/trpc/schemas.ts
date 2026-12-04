import { type } from "arktype";
import type { ChangeIdentity as ChangeIdentityValue } from "../../shared/progress";
import type { HunkComparison as HunkComparisonValue } from "../../shared/hunkHistory";
import type { ActiveTimeSegment as ActiveTimeSegmentValue } from "../../shared/activeTime";

/**
 * A review unit's content identity, never browser-only navigation fields.
 *
 * Declared against the shared type, so the schema and `ChangeIdentity` cannot drift apart.
 */
export const ChangeIdentity = type.declare<ChangeIdentityValue>().type({
  // Browsers send rendered blocks; drop their navigation fields rather than storing them.
  "+": "delete",
  path: "0 < string <= 65000",
  hash: /^[a-f0-9]{64}$/,
  oldLine: "number.integer >= 0",
  newLine: "number.integer >= 0",
  duplicate: "boolean",
  "kind?": "'file' | 'metadata'",
});

/** A hunk or metadata unit; whole files are derived from these and never stored themselves. */
export const UnitIdentity = ChangeIdentity.narrow((identity, ctx) => identity.kind !== "file" || ctx.reject({ message: "Expected a hunk or metadata unit" }));

/** A follow-up flag targets one hunk; whole files and metadata units are never flagged. */
export const HunkIdentity = ChangeIdentity.narrow((identity, ctx) => !identity.kind || ctx.reject({ message: "Follow-ups apply to hunks, not whole files" }));

/** One compared head and base. Git working-tree captures use content hashes; an empty base is a root comparison. */
export const HunkComparison = type.declare<HunkComparisonValue>().type({
  head: /^(?:[a-f0-9]{40,64}|worktree:[a-f0-9]{64})$/,
  base: /^(?:[a-f0-9]{40,64})?$/,
});

/** One browser-recorded stretch of active reading; server/activeTime.ts checks the time range itself. */
export const ActiveTimeSegment = type.declare<ActiveTimeSegmentValue>().type({
  id: /^[\w-]{1,64}$/,
  head: type(/^[\w-]{1,100}$/).or("null"),
  startedAt: "number.safe",
  endedAt: "number.safe",
});
