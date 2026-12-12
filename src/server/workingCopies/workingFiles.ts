import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type {
  WorkingCopy,
  WorkingFile,
  WorkingFileWrite,
} from "../../shared/workingCopies/workingCopies";

/**
 * The largest file the in-browser editor reads or writes.
 *
 * A write sends the whole file as JSON, and the daemon rejects a request body over 1 MB.
 */
const maximumBytes = 500_000;

/** Read a working-copy text file with the content hash a later write must present. */
export async function readWorkingFile(
  workingCopy: WorkingCopy,
  path: string,
): Promise<WorkingFile> {
  return decode(await readFile(await workingFilePath(workingCopy, path)));
}

/**
 * Overwrite a working-copy file only if it still has the contents the editor loaded.
 *
 * A mismatch returns the file's current contents instead of writing, so an edit made by an
 * agent or another editor in the meantime is never overwritten without the reader seeing it.
 */
export async function writeWorkingFile(
  workingCopy: WorkingCopy,
  path: string,
  contents: string,
  expectedHash: string,
): Promise<WorkingFileWrite> {
  const target = await workingFilePath(workingCopy, path);
  if (Buffer.byteLength(contents) > maximumBytes)
    throw new Error("File is too large to edit in Biff");

  const current = decode(await readFile(target));
  if (current.hash !== expectedHash) return { saved: false, current };

  // Writing in place keeps the file's mode and inode; a rename would drop the executable bit.
  await writeFile(target, contents);
  return { saved: true, hash: hashOf(Buffer.from(contents)) };
}

/** Resolve a repository-relative path to an existing regular file inside the working copy. */
async function workingFilePath(workingCopy: WorkingCopy, path: string): Promise<string> {
  const segments = path.split(/[\\/]/);
  if (!path || path.includes("\0") || segments.some((part) => part === ".git" || part === ".jj"))
    throw new Error("Invalid file path");

  const root = await realpath(workingCopy.path);
  let target: string;
  try {
    target = await realpath(resolve(root, path));
  } catch {
    throw new Error(`${path} does not exist in the working copy`);
  }

  // A symlink or `..` segment must not select a file outside the registered working copy.
  if (!target.startsWith(root + sep)) throw new Error("Invalid file path");
  if (!(await lstat(target)).isFile()) throw new Error(`${path} is not a regular file`);
  return target;
}

/** Binary and non-UTF-8 files cannot be written back from a text editor without changing bytes. */
function decode(bytes: Buffer): WorkingFile {
  if (bytes.byteLength > maximumBytes) throw new Error("File is too large to edit in Biff");
  const contents = bytes.toString("utf8");
  if (bytes.includes(0) || !Buffer.from(contents).equals(bytes))
    throw new Error("Only UTF-8 text files can be edited in Biff");
  return { contents, hash: hashOf(bytes) };
}

/** The SHA-256 of a file's bytes, which identifies the version an edit started from. */
function hashOf(bytes: Buffer): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}
