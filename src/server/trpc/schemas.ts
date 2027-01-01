import { type } from "arktype";
import type { HunkIdentity as HunkIdentityValue } from "../../shared/diffs/hunkIdentity";
import type { Comparison as ComparisonValue } from "../../shared/reviews/logicalHunkObservations";
import type { ActiveTimeSegment as ActiveTimeSegmentValue } from "../../shared/reviews/reviewActiveTime";

/**
 * A review unit's content identity, never browser-only navigation fields.
 *
 * Declared against the shared type, so the schema and `HunkIdentity` cannot drift apart.
 */
export const HunkIdentity = type.declare<HunkIdentityValue>().type({
  // Browsers send rendered hunks; drop their navigation fields rather than storing them.
  "+": "delete",
  path: "0 < string <= 65000",
  hash: /^[a-f0-9]{64}$/,
  oldLine: "number.integer >= 0",
  newLine: "number.integer >= 0",
  duplicate: "boolean",
  "kind?": "'metadata'",
});

/** A follow-up flag targets one text hunk; metadata units are never flagged. */
export const TextHunkIdentity = HunkIdentity.narrow(
  (identity, ctx) =>
    !identity.kind || ctx.reject({ message: "Follow-ups apply to hunks, not metadata units" }),
);

/** Biff identifies each Git working-tree snapshot by its content hash. */
const WorkingTreeHead = /^worktree:[a-f0-9]{64}$/;
export const ComparisonHead = type(/^[a-f0-9]{40,64}$/).or(WorkingTreeHead);

/** One compared head and base. An empty base is a root comparison. */
export const Comparison = type.declare<ComparisonValue>().type({
  head: ComparisonHead,
  base: /^(?:[a-f0-9]{40,64})?$/,
});

/** The longest stretch one segment may cover, so a tab left open overnight cannot record a day. */
const maxActiveTimeSegmentMs = 12 * 60 * 60 * 1000;

/** Browsers on other machines may run slightly ahead of the daemon's clock. */
const maxClockLeadMs = 5 * 60 * 1000;

/** One browser-recorded stretch of active reading, in epoch milliseconds, ending no later than now. */
export const ActiveTimeSegment = type
  .declare<ActiveTimeSegmentValue>()
  .type({
    id: /^[\w-]{1,64}$/,
    head: type(/^[\w-]{1,100}$/)
      .or(WorkingTreeHead)
      .or("null"),
    startedAt: "number.integer > 0",
    endedAt: "number.integer > 0",
  })
  .narrow(
    (segment, ctx) =>
      (segment.endedAt >= segment.startedAt &&
        segment.endedAt - segment.startedAt <= maxActiveTimeSegmentMs &&
        segment.endedAt <= Date.now() + maxClockLeadMs) ||
      ctx.reject({ message: "Invalid active time range" }),
  );

/** Comment and anchor text: present, not only whitespace, and within GitHub's limit. */
export const CommentText = type("string.nonblank").and("string <= 65000");

/** A full Git commit SHA, as GitHub's review APIs require. */
export const CommitSha = /^[a-f0-9]{40}$/;

/**
 * A line comment as the browser submits it, keeping only the fields GitHub publication uses.
 *
 * `id` is the pending comment's stable identity in Biff. `commitId` and `baseCommitId` pin the
 * comparison it was written against.
 */
export const PendingCommentInput = type({
  "+": "delete",
  path: CommentText,
  line: "number.integer > 0",
  side: "'LEFT' | 'RIGHT'",
  body: CommentText,
  "id?": /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/,
  "commitId?": CommitSha,
  "baseCommitId?": CommitSha,
  // Only `true` matters; `false` behaves as absent.
  "reanchor?": "boolean",
});

/** Receipt keys for displayed messages, such as `github:42` or `general:7`. */
export const ReadKeys = type("0 < string <= 200").array().atMostLength(10000);

/**
 * A browser-generated ID that makes a publication safe to retry after a lost response.
 *
 * It is a lowercase UUID, as `crypto.randomUUID()` makes, because GitHub's hidden publication
 * marker carries it and recovery matches the marker in lowercase.
 */
const SubmissionUuid = type(
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/,
).describe("a lowercase UUID");
export const SubmissionId = { "submissionId?": SubmissionUuid } as const;

/** The same ID, for appends whose every caller sends one. */
export const RequiredSubmissionId = { submissionId: SubmissionUuid } as const;

/** A repository-relative path or revision the browser names; the services check their exact forms. */
export const PathOrRevision = type("string.nonblank").and("string <= 65000");
