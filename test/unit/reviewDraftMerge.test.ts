import { describe, expect, it } from "bun:test";
import type { DraftComment, ReviewDraft } from "../../shared/types";
import {
  mergeAttachments,
  publicationResultMatches,
  sameDraftIntent,
  unpublishedComments,
} from "../../src/reviewDraftMerge";

describe("reviewDraftMerge", () => {
  it("keeps newer text while taking the server's location for a comment", () => {
    // Given the reader edited a comment the server has since moved to line 7
    const current = draft([comment("c1", "Edited", 3)]);
    const saved = draft([comment("c1", "Original", 7)]);

    // When the server's draft is merged into the browser's
    const merged = mergeAttachments(current, saved);

    // Then the comment has the reader's text on the server's line
    expect(merged.comments).toMatchObject([{ id: "c1", body: "Edited", line: 7 }]);
  });

  it("keeps the reader's chosen line for a re-anchored comment", () => {
    // Given the reader moved a comment to line 9 while the server still has it on line 3
    const current = draft([{ ...comment("c1", "Note", 9), reanchor: true }]);
    const saved = draft([comment("c1", "Note", 3)]);

    // When the server's draft is merged into the browser's
    const merged = mergeAttachments(current, saved);

    // Then the comment stays on line 9
    expect(merged.comments).toMatchObject([{ id: "c1", line: 9 }]);
  });

  it("treats a server move as the same draft", () => {
    // Given the server moved a comment without changing its text
    const left = draft([comment("c1", "Note", 3)]);
    const right = draft([comment("c1", "Note", 7)]);

    // When the drafts are compared
    const same = sameDraftIntent(left, right);

    // Then they hold the same intent
    expect(same).toEqual(true);
  });

  it("treats a text edit as a different draft", () => {
    // Given the reader edited a comment's text
    const left = draft([comment("c1", "Note", 3)]);
    const right = draft([comment("c1", "Edited note", 3)]);

    // When the drafts are compared
    const same = sameDraftIntent(left, right);

    // Then they differ
    expect(same).toEqual(false);
  });

  it("removes a published comment whose text still matches", () => {
    // Given a draft with two comments, one of which was published
    const current = [comment("c1", "Publish me", 3), comment("c2", "Keep me", 5)];

    // When the publication is acknowledged
    const remaining = unpublishedComments(current, [comment("c1", "Publish me", 3)]);

    // Then only the other comment remains
    expect(remaining.map((entry) => entry.id)).toEqual(["c2"]);
  });

  it("keeps a comment edited during its publication under a new ID", () => {
    // Given the reader edited a comment after it was sent for publication
    const current = [comment("c1", "Edited while sending", 3)];

    // When the publication of the older text is acknowledged
    const remaining = unpublishedComments(current, [comment("c1", "Original", 3)]);

    // Then the edit remains, with a new ID so a retry cannot publish it twice
    expect(remaining.map((entry) => [entry.body, entry.id === "c1"])).toEqual([
      ["Edited while sending", false],
    ]);
  });

  it("becomes the server's fork when the server kept an edited sent comment", () => {
    // Given the reader edited a sent comment, and the server forked it as c2
    const current = [comment("c1", "Edited while sending", 3)];
    const confirmed = draft([{ ...comment("c2", "Edited while sending", 3), supersedes: "c1" }]);

    // When the publication of the older text is acknowledged
    const remaining = unpublishedComments(current, [comment("c1", "Original", 3)], confirmed);

    // Then the remaining comment is the server's fork
    expect(remaining.map((entry) => entry.id)).toEqual(["c2"]);
  });

  it("recognizes a server draft that only reflects our publication", () => {
    // Given a draft with a summary and two comments, one of which was published
    const before = { ...draft([comment("c1", "Sent", 3), comment("c2", "Kept", 5)]), body: "LGTM" };
    const sent = { ...draft([comment("c1", "Sent", 3)]), body: "LGTM" };

    // When the server answers with the summary cleared and only the other comment left
    const matches = publicationResultMatches(before, sent, draft([comment("c2", "Kept", 5)]));

    // Then the answer is our own acknowledgement
    expect(matches).toEqual(true);
  });

  it("does not mistake another tab's new comment for our publication", () => {
    // Given a draft with one comment that was published
    const before = draft([comment("c1", "Sent", 3)]);
    const sent = draft([comment("c1", "Sent", 3)]);

    // When the server answers with a comment another tab added
    const matches = publicationResultMatches(before, sent, draft([comment("c9", "Other tab", 8)]));

    // Then the answer includes changes beyond our publication
    expect(matches).toEqual(false);
  });
});

function draft(comments: DraftComment[]): ReviewDraft {
  return { commitId: "head", body: "", comments };
}

function comment(id: string, body: string, line: number): DraftComment {
  return { id, body, path: "src/app.ts", side: "RIGHT", line };
}
