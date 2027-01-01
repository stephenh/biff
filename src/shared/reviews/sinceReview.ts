import type { HunkIdentity } from "../diffs/hunkIdentity";

export interface SinceReview {
  review?: { id: number; head: string; base: string; submittedAt: string | null };
  head: string | null;
  base: string | null;
  hunks: (HunkIdentity & { sinceReview: "existing" | "new"; present: boolean })[];
}
