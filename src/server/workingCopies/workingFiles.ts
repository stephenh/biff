import { constants } from "node:fs";
import { open, realpath, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { Storage } from "../database/storage";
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
  storage: Storage,
  workingCopy: WorkingCopy,
  path: string,
): Promise<WorkingFile> {
  return withWorkingFile(storage, workingCopy, path, constants.O_RDONLY, async (file) =>
    decode(await file.readFile()),
  );
}

/**
 * Overwrite a working-copy file only if it still has the contents the editor loaded.
 *
 * Compare and write in the same queue so two Biff saves cannot both accept the old hash.
 * Other programs do not share this lock. We detect their changes up to the final read.
 */
export async function writeWorkingFile(
  storage: Storage,
  workingCopy: WorkingCopy,
  path: string,
  contents: string,
  expectedHash: string,
): Promise<WorkingFileWrite> {
  const bytes = Buffer.from(contents);
  if (bytes.length > maximumBytes) throw new Error("File is too large to edit in Biff");

  return withWorkingFile<WorkingFileWrite>(
    storage,
    workingCopy,
    path,
    constants.O_RDWR,
    async (file) => {
      const current = decode(await file.readFile());
      if (current.hash !== expectedHash) return { saved: false, current };

      // Start at byte zero because the read advanced the cursor. Trim any leftover bytes afterward.
      const { bytesWritten } = await file.write(bytes, 0, bytes.length, 0);
      if (bytesWritten !== bytes.length) throw new Error(`Could not write all of ${path}`);
      await file.truncate(bytes.length);
      return { saved: true, hash: hashOf(bytes) };
    },
  );
}

/**
 * Serialize reads and saves by absolute path so another tab cannot read a half-written file.
 *
 * Check the path after waiting, then use the same open file for the hash check and the write.
 */
async function withWorkingFile<T>(
  storage: Storage,
  workingCopy: WorkingCopy,
  path: string,
  mode: number,
  operation: (file: FileHandle) => Promise<T>,
): Promise<T> {
  const segments = path.split(/[\\/]/);
  if (path.includes("\0") || segments.some((part) => ["", ".", "..", ".git", ".jj"].includes(part)))
    throw new Error("Invalid file path");

  // Registration stores the canonical root. A symlink would edit its destination, not the reviewed file.
  const requested = join(workingCopy.path, path);
  return storage.serialize(`file:${requested}`, async () => {
    const target = await realpath(requested).catch(() => {
      throw new Error(`${path} does not exist in the working copy`);
    });
    if (target !== requested) throw new Error("Invalid file path");

    // Never follow a replacement symlink or block on a named pipe before checking its type.
    const file = await open(target, mode | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile()) throw new Error(`${path} is not a regular file`);
      if (info.nlink !== 1) throw new Error("Cannot edit a hard-linked file in Biff");
      if (info.size > maximumBytes) throw new Error("File is too large to edit in Biff");
      return await operation(file);
    } finally {
      await file.close();
    }
  });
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
