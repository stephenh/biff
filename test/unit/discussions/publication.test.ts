import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createApi } from "../../../src/server/daemon/api";
import { stopServices, type Services } from "../../../src/server/daemon/services";
import { Storage } from "../../../src/server/database/storage";
import type { Publication } from "../../../src/server/discussions/publication";
import { createCaller } from "../../../src/server/trpc/router";
import type { ReviewSubmission } from "../../../src/shared/types";
import { apiClient } from "../../support/apiClient";
import { testServices } from "../../support/testServices";
import { FakeGitHub, type FakePullRequest } from "../../fakes/FakeGitHub";

const head = "a".repeat(40);
const base = "b".repeat(40);
const alias = "example/project/12";
/** gh's error when GitHub's HTTP/2 stream drops. It doesn't say whether a write reached GitHub. */
const cancelled = "stream error: stream ID 1; CANCEL; received from peer";

describe("publication", () => {
  let github: FakeGitHub;
  let remote: FakePullRequest;
  let services: Services;

  beforeEach(() => {
    github = new FakeGitHub();
    remote = github.open(alias, { head, base });
    // An inline thread whose root, comment 42, accepts replies.
    remote.activity.conversation = {
      comments: [],
      inline: [{ id: 42, body: "Root", user: { login: "author" }, html_url: "", path: "a.ts" }],
      reviews: [],
    };
    services = testServices(new Storage(":memory:"), github);
  });
  afterEach(async () => {
    await stopServices(services);
  });

  test("immediate inline comments preserve old-side line coordinates", async () => {
    // Given a line comment composed against the current head
    const comment = {
      path: "src/a file.ts",
      line: 12,
      side: "LEFT" as const,
      body: "Keep this line.\n日本語",
    };
    // When the inline-comment procedure receives it
    await apiClient(createApi(services)).pr.postInlineComment.mutate({
      pr: { repo: "example/project", number: 12 },
      commitId: head,
      comment,
    });
    // Then GitHub holds a comment at the exact reviewed commit, side, and text
    expect(remote.published.inline).toMatchObject([{ commit_id: head, ...comment }]);
  });

  test("the inline API forwards a stable submission receipt to GitHub", async () => {
    // Given a comment submitted with an idempotency key
    const id = "10000000-0000-4000-8000-000000000001";
    const body = {
      commitId: head,
      comment: { path: "src/file.ts", line: 3, side: "RIGHT" as const, body: "Publish only once" },
    };
    // When the same submission is sent twice
    for (let attempt = 0; attempt < 2; attempt++) {
      await apiClient(createApi(services)).pr.postInlineComment.mutate({
        pr: { repo: "example/project", number: 12 },
        ...body,
        submissionId: id,
      });
    }
    // Then GitHub holds one comment with a recoverable receipt
    expect(remote.published.inline.map((comment) => comment.body)).toEqual([
      `Publish only once\n\n<!-- biff:${id}:${id} -->`,
    ]);
  });

  test("a retry recovers a reply whose GitHub response was lost", async () => {
    // Given GitHub accepts the reply but its response is lost
    loseNextReply();
    const id = "10000000-0000-4000-8000-000000000002";
    await services.publication
      .comment("example/project", "12", "Keep this reply", 42, id)
      .catch(() => {});
    // When the same submission is retried
    await services.publication.comment("example/project", "12", "Keep this reply", 42, id);
    // Then GitHub holds only the first reply
    expect(replies()).toEqual(["Keep this reply"]);
  });

  test("a receipt recovers across restart even if the PR head changed", async () => {
    // Given an inline comment successfully published against the old head
    const id = "10000000-0000-4000-8000-000000000003";
    const comment = { path: "src/file.ts", line: 3, side: "RIGHT" as const, body: "Published" };
    const published = await publicationFor(github).inlineComment(
      "example/project",
      "12",
      head,
      comment,
      id,
    );
    // And the PR receives new commits before the server restarts
    remote.activity.head = "c".repeat(40);
    // When a fresh server receives a retry of the old submission
    const recovered = await publicationFor(github).inlineComment(
      "example/project",
      "12",
      head,
      comment,
      id,
    );
    // Then it returns the already-published comment rather than posting stale coordinates
    expect(recovered.id).toEqual(published.id);
  });

  test("concurrent retries publish a submission only once", async () => {
    // Given two simultaneous requests with the same receipt
    const id = "10000000-0000-4000-8000-000000000004";
    // When both requests reach the server
    await Promise.all([
      services.publication.comment("example/project", "12", "One reply", 42, id),
      services.publication.comment("example/project", "12", "One reply", 42, id),
    ]);
    // Then GitHub holds one reply
    expect(replies()).toEqual(["One reply"]);
  });

  test("invalid submission IDs are rejected before publication", async () => {
    // Given an invalid receipt supplied by a client
    // When it is used to publish a reply
    const result = createCaller(services).pr.postComment({
      pr: { repo: "example/project", number: 12 },
      body: "Do not publish",
      replyTo: 42,
      submissionId: "invalid",
    });
    // Then the malformed receipt is rejected
    await expect(result).rejects.toThrow("submissionId must be a lowercase UUID");
  });

  test("a cancelled review response recovers the receipt without repeating the write", async () => {
    // Given a review accepted by GitHub before its response stream is cancelled
    loseNextReview();
    // When publishing through the retry-safe review operation
    await services.publication.submitReview(
      "example/project",
      "12",
      review("Keep my review."),
      "11111111-1111-4111-8111-111111111111",
    );
    // Then GitHub holds one review
    expect(remote.published.reviews.length).toEqual(1);
  });

  test("persistent stream cancellation reports unconfirmed publication rather than raw transport output", async () => {
    // Given an unavailable GitHub connection
    github.submitReview = async () => {
      throw new Error(cancelled);
    };
    github.findSubmittedReview = async () => {
      throw new Error(cancelled);
    };
    // When a review cannot be checked or published
    const result = services.publication.submitReview(
      "example/project",
      "12",
      review("Keep my review."),
      "11111111-1111-4111-8111-111111111111",
    );
    // Then the error explains the safe next action without claiming the review was rejected
    await expect(result).rejects.toThrow(
      "Your review is saved in Biff, but publication is unconfirmed. Retry will check GitHub before resubmitting.",
    );
  });

  test("an interrupted write without a receipt is not automatically repeated", async () => {
    // Given a write whose connection drops before GitHub accepts it
    let writes = 0;
    github.submitReview = async () => {
      writes++;
      throw new Error(cancelled);
    };
    // When publication is interrupted
    await services.publication
      .submitReview(
        "example/project",
        "12",
        review("Keep my review."),
        "11111111-1111-4111-8111-111111111111",
      )
      .catch(() => undefined);
    // Then receipt recovery never blindly repeats a write
    expect(writes).toEqual(1);
  });

  test("a gateway error after GitHub accepted the review recovers its receipt", async () => {
    // Given GitHub accepts the review, then its gateway answers with a 502
    const submit = github.submitReview.bind(github);
    github.submitReview = async (...args) => {
      await submit(...args);
      throw new Error("gh: HTTP 502");
    };
    // When the review is submitted
    const receipt = await services.publication.submitReview(
      "example/project",
      "12",
      review("Keep my review."),
      "11111111-1111-4111-8111-111111111111",
    );
    // Then Biff returns the review GitHub holds
    expect(receipt.id).toEqual(remote.published.reviews[0].id);
  });

  test("a timed-out write with no receipt reports the review as unconfirmed", async () => {
    // Given gh times out before GitHub's answer arrives, and GitHub holds no review yet
    github.submitReview = async () => {
      throw new Error("gh timed out after 60 seconds");
    };
    // When the review is submitted
    const result = services.publication.submitReview(
      "example/project",
      "12",
      review("Keep my review."),
      "11111111-1111-4111-8111-111111111111",
    );
    // Then the error says the outcome is unknown and that Retry checks GitHub first
    await expect(result).rejects.toThrow(
      "Your review is saved in Biff, but publication is unconfirmed. Retry will check GitHub before resubmitting.",
    );
  });

  /** Let GitHub accept the next reply, then drop the connection before it answers. */
  function loseNextReply() {
    const post = github.postComment.bind(github);
    github.postComment = async (...args) => {
      github.postComment = post;
      await post(...args);
      throw new Error(cancelled);
    };
  }

  /** Let GitHub accept the next review, then drop the connection before it answers. */
  function loseNextReview() {
    const submit = github.submitReview.bind(github);
    github.submitReview = async (...args) => {
      github.submitReview = submit;
      await submit(...args);
      throw new Error(cancelled);
    };
  }

  /** The bodies of the replies GitHub holds in thread 42, without their hidden markers. */
  function replies(): string[] {
    return remote.published.inline
      .filter((comment) => comment.in_reply_to_id === 42)
      .map((comment) => comment.body.replace(/\n\n<!-- biff:.* -->$/, ""));
  }
});

/** A `Publication` over `github` and a fresh database, as a new server instance has. */
function publicationFor(github: FakeGitHub): Publication {
  return testServices(new Storage(":memory:"), github).publication;
}

/** A Comment review of the head with only a summary. */
function review(body: string): ReviewSubmission {
  return { commitId: head, event: "COMMENT", body, comments: [] };
}
