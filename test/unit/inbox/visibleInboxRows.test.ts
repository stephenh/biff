import { describe, expect, it } from "bun:test";
import type { InboxPR } from "../../../src/shared/inbox/inbox";
import { visibleInboxRows, type InboxSelection } from "../../../src/client/inbox/visibleInboxRows";

const now = Date.parse("2026-10-20T00:00:00Z");

describe("visibleInboxRows", () => {
  it("orders author tabs by their oldest PR, with Dependabot last", () => {
    // Given dependabot's PR is oldest, then alice's, then bob's
    const prs = [pr(1, "bob", "2026-10-19"), pr(2, "dependabot[bot]", "2026-10-01")];
    // And alice has a newer and an older PR
    prs.push(pr(3, "alice", "2026-10-18"), pr(4, "alice", "2026-10-10"));

    // When Needs Review groups them by author
    const shown = visibleInboxRows(prs, selection({ tab: "requested" }), now);

    // Then humans come first by their oldest PR, and Dependabot comes last
    expect(shown.authors.map((author) => author.login)).toEqual([
      "alice",
      "bob",
      "dependabot[bot]",
    ]);
  });

  it("selects the first author tab when the requested author has no PRs", () => {
    // Given PRs from alice and bob
    const prs = [pr(1, "alice", "2026-10-10"), pr(2, "bob", "2026-10-15")];

    // When the URL asks for carol
    const shown = visibleInboxRows(
      prs,
      selection({ tab: "requested", requestedAuthor: "carol" }),
      now,
    );

    // Then alice's tab is selected
    expect(shown.author).toEqual("alice");
  });

  it("leaves Dependabot out of the All author tab", () => {
    // Given PRs from alice and Dependabot
    const prs = [pr(1, "alice", "2026-10-10"), pr(2, "dependabot", "2026-10-15")];

    // When the All author tab is selected
    const shown = visibleInboxRows(
      prs,
      selection({ tab: "requested", requestedAuthor: "all" }),
      now,
    );

    // Then only alice's PR is listed
    expect(shown.rows.map((row) => row.number)).toEqual([1]);
  });

  it("counts only Dependabot's PRs on the status tabs of its author tab", () => {
    // Given an archived Dependabot PR and an active human PR
    const archived = pr(1, "dependabot", "2026-10-10");
    archived.personal.archived = true;
    const prs = [archived, pr(2, "alice", "2026-10-15")];

    // When the Dependabot tab is selected under All
    const shown = visibleInboxRows(
      prs,
      selection({ tab: "requested", mode: "all", requestedAuthor: "dependabot" }),
      now,
    );

    // Then the counts cover Dependabot's one archived PR
    expect(shown.counts).toEqual({
      todo: 0,
      waiting: 0,
      shipped: 0,
      "follow-ups": 0,
      snoozed: 0,
      archived: 1,
      all: 1,
    });
  });

  it("lists older PRs first in Needs Review", () => {
    // Given a newer and an older PR from the same author
    const prs = [pr(1, "alice", "2026-10-15"), pr(2, "alice", "2026-10-10")];

    // When Needs Review lists alice's PRs
    const shown = visibleInboxRows(
      prs,
      selection({ tab: "requested", requestedAuthor: "alice" }),
      now,
    );

    // Then the older PR comes first
    expect(shown.rows.map((row) => row.number)).toEqual([2, 1]);
  });

  it("lists the newest PRs first in My PRs", () => {
    // Given an older and a newer PR
    const prs = [pr(1, "me", "2026-10-10"), pr(2, "me", "2026-10-15")];

    // When My PRs lists them
    const shown = visibleInboxRows(prs, selection({ tab: "authored" }), now);

    // Then the newer PR comes first
    expect(shown.rows.map((row) => row.number)).toEqual([2, 1]);
  });

  it("matches the search against title, repository, number, and author", () => {
    // Given PRs from alice and bob
    const prs = [pr(1, "alice", "2026-10-10"), pr(2, "bob", "2026-10-15")];

    // When searching for Bob in capitals
    const shown = visibleInboxRows(prs, selection({ tab: "authored", search: " BOB " }), now);

    // Then only bob's PR is listed
    expect(shown.rows.map((row) => row.number)).toEqual([2]);
  });

  it("keeps a restored PR in Todo while GitHub still reports it archived", () => {
    // Given a PR GitHub archived that the reader restored until tomorrow
    const restored = pr(1, "me", "2026-10-10");
    restored.autoArchivedAt = now - 1_000;
    restored.personal.restoredUntil = now + 86_400_000;

    // When My PRs shows Todo
    const shown = visibleInboxRows([restored], selection({ tab: "authored" }), now);

    // Then the PR is listed
    expect(shown.rows.map((row) => row.number)).toEqual([1]);
  });

  it("offers a saved repository that has no PRs", () => {
    // Given PRs only in example/repo
    const prs = [pr(1, "me", "2026-10-10")];

    // When the saved repository filter is example/other
    const shown = visibleInboxRows(
      prs,
      selection({ tab: "authored", repository: "example/other" }),
      now,
    );

    // Then both repositories can be chosen
    expect(shown.repositories).toEqual(["example/repo", "example/other"]);
  });
});

function selection(overrides: Partial<InboxSelection>): InboxSelection {
  return {
    tab: "authored",
    mode: "todo",
    repository: "",
    search: "",
    requestedAuthor: "",
    ...overrides,
  };
}

function pr(number: number, author: string, createdAt: string): InboxPR {
  return {
    id: `example/repo/${number}`,
    title: `PR ${number}`,
    number,
    url: `https://github.com/example/repo/pull/${number}`,
    repository: { nameWithOwner: "example/repo" },
    author: { login: author },
    createdAt: `${createdAt}T00:00:00Z`,
    updatedAt: "2026-10-19T00:00:00Z",
    isDraft: false,
    personal: { archived: false, restoredUntil: 0, snoozeUntil: 0 },
    needsReview: true,
    unreadThreads: 0,
    followUpCount: 0,
  };
}
