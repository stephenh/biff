import { describe, expect, it } from "bun:test";
import { activities } from "../../../src/client/resources/activity";

describe("activity", () => {
  it("shows an unclaimed key in the page header", () => {
    // Given no open dialog claims the key
    // When Activity looks up who shows its entries
    const claimant = activities.claimant("unclaimed");
    // Then the page header shows them
    expect(claimant).toBeUndefined();
  });

  it("shows a key in the dialog that claimed it last", () => {
    // Given file comments claims the key
    const releaseOuter = activities.claim("file-comments", ["nested"]);
    // And a thread dialog opens on top and claims it too
    const releaseInner = activities.claim("thread", ["nested"]);
    // When Activity looks up who shows its entries
    const claimant = activities.claimant("nested");
    // Then the thread dialog shows them
    expect(claimant).toEqual("thread");
    releaseInner();
    releaseOuter();
  });

  it("returns a key to the page header when its dialog closes", () => {
    // Given a dialog claims the key
    const release = activities.claim("overview", ["released"]);
    // When the dialog closes
    release();
    // Then the page header shows its entries again
    expect(activities.claimant("released")).toBeUndefined();
  });

  it("returns a key to the dialog beneath when the dialog on top closes", () => {
    // Given file comments claims the key
    const releaseOuter = activities.claim("file-comments", ["returned"]);
    // And a thread dialog opens on top and claims it too
    const releaseInner = activities.claim("thread", ["returned"]);
    // When the thread dialog closes
    releaseInner();
    // Then file comments shows the key's entries again
    expect(activities.claimant("returned")).toEqual("file-comments");
    releaseOuter();
  });

  it("keeps a dialog's place in line when its keys change", () => {
    // Given file comments claims the key
    const releaseOuter = activities.claim("file-comments", ["kept"]);
    // And a drawer opens on top and claims it too
    const releaseInner = activities.claim("drawer", ["kept"]);
    // When file comments claims again with another key added
    activities.claim("file-comments", ["kept", "thread"]);
    // Then the drawer still shows the key's entries
    expect(activities.claimant("kept")).toEqual("drawer");
    releaseInner();
    releaseOuter();
  });
});
