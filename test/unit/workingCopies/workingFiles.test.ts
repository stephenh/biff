import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Storage } from "../../../src/server/database/storage";
import { runCommand } from "../../../src/server/daemon/commands";
import { stopServices, type Services } from "../../../src/server/daemon/services";
import { createCaller } from "../../../src/server/trpc/router";
import { testServices } from "../../support/testServices";

describe("workingFiles", () => {
  let directory: string;
  let repo: string;
  let id: string;
  let services: Services;
  let api: ReturnType<typeof createCaller>;
  beforeAll(async () => {
    directory = await mkdtemp("/tmp/opencode/biff-working-files-");
  });
  beforeEach(async () => {
    repo = await mkdtemp(join(directory, "repository-"));
    await runCommand(["git", "init", "--initial-branch=main"], { cwd: repo });
    await writeFile(join(repo, "example.ts"), "const a = 1;\n");
    services = testServices(new Storage(":memory:"));
    id = (await services.workingCopies.add(repo)).id;
    api = createCaller(services);
  });
  afterEach(async () => {
    await stopServices(services);
  });
  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  test("a write with the hash that was read replaces the file's contents", async () => {
    // Given the file as the editor loaded it
    const file = await api.workingCopies.file({ id, path: "example.ts" });
    // When the reader's text is written with that hash
    await api.workingCopies.writeFile({
      id,
      path: "example.ts",
      contents: "edit\n",
      hash: file.hash,
    });
    // Then the file on disk holds the reader's text
    expect(await readFile(join(repo, "example.ts"), "utf8")).toEqual("edit\n");
  });

  test("a saved write returns the hash a later write must present", async () => {
    // Given the file as the editor loaded it
    const file = await api.workingCopies.file({ id, path: "example.ts" });
    // When the reader's text is written
    const write = await api.workingCopies.writeFile({
      id,
      path: "example.ts",
      contents: "edit\n",
      hash: file.hash,
    });
    // Then the answer names the contents now on disk
    expect(write).toEqual({
      saved: true,
      hash: (await api.workingCopies.file({ id, path: "example.ts" })).hash,
    });
  });

  test("a write to a file that changed since it was read returns the file on disk", async () => {
    // Given the file as the editor loaded it
    const file = await api.workingCopies.file({ id, path: "example.ts" });
    // And another program changed it afterward
    await writeFile(join(repo, "example.ts"), "agent edit\n");
    const current = await api.workingCopies.file({ id, path: "example.ts" });
    // When the reader's text is written with the hash it loaded
    const write = await api.workingCopies.writeFile({
      id,
      path: "example.ts",
      contents: "edit\n",
      hash: file.hash,
    });
    // Then the answer holds the other program's contents instead of saving
    expect(write).toEqual({ saved: false, current });
  });

  test("a write to a file that changed since it was read leaves the file as it is", async () => {
    // Given the file as the editor loaded it
    const file = await api.workingCopies.file({ id, path: "example.ts" });
    // And another program changed it afterward
    await writeFile(join(repo, "example.ts"), "agent edit\n");
    // When the reader's text is written with the hash it loaded
    await api.workingCopies.writeFile({
      id,
      path: "example.ts",
      contents: "edit\n",
      hash: file.hash,
    });
    // Then the other program's contents are still on disk
    expect(await readFile(join(repo, "example.ts"), "utf8")).toEqual("agent edit\n");
  });

  test("a write keeps the file's executable bit", async () => {
    // Given an executable script
    await writeFile(join(repo, "run.sh"), "#!/bin/sh\n");
    await chmod(join(repo, "run.sh"), 0o755);
    const file = await api.workingCopies.file({ id, path: "run.sh" });
    // When the reader's text is written
    await api.workingCopies.writeFile({
      id,
      path: "run.sh",
      contents: "#!/bin/sh\necho\n",
      hash: file.hash,
    });
    // Then the script is still executable
    expect((await stat(join(repo, "run.sh"))).mode & 0o777).toEqual(0o755);
  });

  test("a path that leaves the working copy is rejected", async () => {
    // Given a file beside the working copy
    await writeFile(join(directory, "outside.ts"), "outside\n");
    // When the editor asks for it with a relative path
    const read = api.workingCopies.file({ id, path: "../outside.ts" });
    // Then the read is refused
    await expect(read).rejects.toThrow("Invalid file path");
  });

  test("a symlink to a file outside the working copy is rejected", async () => {
    // Given a link in the working copy to a file beside it
    await writeFile(join(directory, "linked.ts"), "outside\n");
    await symlink(join(directory, "linked.ts"), join(repo, "link.ts"));
    // When the editor asks for the link
    const read = api.workingCopies.file({ id, path: "link.ts" });
    // Then the read is refused
    await expect(read).rejects.toThrow("Invalid file path");
  });

  test("a file inside the repository's Git directory is rejected", async () => {
    // Given a registered Git working copy
    // When the editor asks for Git's own configuration
    const read = api.workingCopies.file({ id, path: ".git/config" });
    // Then the read is refused
    await expect(read).rejects.toThrow("Invalid file path");
  });

  test("a binary file is rejected", async () => {
    // Given a file with a NUL byte
    await writeFile(join(repo, "image.bin"), Buffer.from([0x89, 0x50, 0x00, 0x47]));
    // When the editor asks for it
    const read = api.workingCopies.file({ id, path: "image.bin" });
    // Then the read is refused, because writing it back as text would change its bytes
    await expect(read).rejects.toThrow("Only UTF-8 text files can be edited in Biff");
  });

  test("a file that does not exist is rejected by name", async () => {
    // Given a working copy without the file
    // When the editor asks for it
    const read = api.workingCopies.file({ id, path: "missing.ts" });
    // Then the error names the file
    await expect(read).rejects.toThrow("missing.ts does not exist in the working copy");
  });

  test("only one of two concurrent edits based on the same file can save", async () => {
    // Given a file large enough for two reads to overlap
    const path = "example.ts";
    await writeFile(join(repo, path), "start\n".repeat(80_000));
    // And two readers who opened the same version
    const { hash } = await api.workingCopies.file({ id, path });
    // When both save different text at once
    const results = await Promise.all([
      api.workingCopies.writeFile({ id, path, hash, contents: "first\n" }),
      api.workingCopies.writeFile({ id, path, hash, contents: "second\n" }),
    ]);
    // Then the losing reader gets the winner's text as a conflict
    const current = await api.workingCopies.file({ id, path });
    expect(results.filter((result) => !result.saved)).toEqual([{ saved: false, current }]);
  });

  test("a link cannot turn an edit into a write to repository metadata", async () => {
    // Given a file name pointing to Git's configuration
    await symlink(".git/config", join(repo, "settings"));
    // When the reader tries to open it for editing
    const read = api.workingCopies.file({ id, path: "settings" });
    // Then Biff refuses the link just like the direct path
    await expect(read).rejects.toThrow("Invalid file path");
  });
});
