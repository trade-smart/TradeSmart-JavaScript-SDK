// The hardened file operations shared by the token file and the saved-keys file: an atomic
// private write (directory 0700, temp file created exclusively with mode 0600, fsync, rename) and
// a private read (one open file: owner and mode are checked on that handle and the text is read
// from it). Messages name the file, never its contents.
import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import nodePath from "node:path";

/** Test seam for the file operations of the writer. */
export interface WriteHooks {
  rename?: (from: string, to: string) => Promise<void> | void;
}

/** Write `payload` to `path` atomically; no partial file is left on failure (rethrown). */
export async function writePrivateFile(
  path: string,
  payload: string,
  hooks: WriteHooks = {},
): Promise<void> {
  const dir = nodePath.dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = nodePath.join(
    dir,
    `.${nodePath.basename(path)}.${randomBytes(8).toString("hex")}.tmp`,
  );
  try {
    const handle = await open(temp, "wx", 0o600);
    try {
      // Explicit mode whatever the umask (a no-op for the mode bits on Windows).
      await handle.chmod(0o600);
      await handle.writeFile(payload, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await (hooks.rename ?? rename)(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** The POSIX owner and mode check; `null` when the file is fine (always on Windows). */
export function privacyProblem(
  what: string,
  where: string,
  uid: number,
  mode: number,
): string | null {
  if (process.platform === "win32" || typeof process.geteuid !== "function") return null;
  if (uid !== process.geteuid()) {
    return `the ${what} at ${where} is owned by another user; delete it and log in again`;
  }
  if ((mode & 0o077) !== 0) {
    return (
      `the ${what} at ${where} has unsafe permissions (group or others can access it); ` +
      "delete it and log in again, or restrict it with chmod 600"
    );
  }
  return null;
}

/** Longest file `recognise` reads; both files are far smaller. */
const RECOGNISE_LIMIT = 1024 * 1024;

/**
 * Read from the open handle `fd`, from its start, at most `limit + 1` bytes. The bytes when the
 * file holds `limit` or fewer, `null` when it holds more (too large).
 */
export function readAtMost(fd: number, limit: number): Buffer | null {
  const buffer = Buffer.alloc(limit + 1);
  let filled = 0;
  while (filled < buffer.length) {
    const count = readSync(fd, buffer, filled, buffer.length - filled, filled);
    if (count === 0) break;
    filled += count;
  }
  return filled > limit ? null : buffer.subarray(0, filled);
}

export type FileKind = "missing" | "ours" | "foreign";

/**
 * What the file at `path` is, judged by `ours(json)` on its parsed JSON (no owner/mode check: it
 * only decides whether the file may be removed). `missing` when there is none; `foreign` when it
 * is not a regular file, is larger than 1 MiB, is not UTF-8 or JSON, or `ours` says no. Other
 * operating-system errors (no permission, ...) are rethrown.
 */
export function recognise(path: string, ours: (data: unknown) => boolean): FileKind {
  let fd: number;
  try {
    // Non-blocking, so that a named pipe in the file's place cannot hang the command (Windows
    // has no O_NONBLOCK and no such pipes in the file system).
    const nonBlocking = process.platform === "win32" ? 0 : constants.O_NONBLOCK;
    fd = openSync(path, constants.O_RDONLY | nonBlocking);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > RECOGNISE_LIMIT) return "foreign";
    let data: unknown;
    try {
      // Bounded too, in case the file grew after the size check.
      const bytes = readAtMost(fd, RECOGNISE_LIMIT);
      if (bytes === null) return "foreign";
      data = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
    } catch {
      return "foreign";
    }
    return ours(data) ? "ours" : "foreign";
  } finally {
    closeSync(fd);
  }
}

/** The keys of `data` when it is a JSON object (not an array), else `null`. */
export function objectKeys(data: unknown): ReadonlySet<string> | null {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  return new Set(Object.keys(data));
}

/**
 * Read the UTF-8 text at `path` from one open handle after the owner/mode check. `null` when
 * there is no file; every other problem throws `fail(message)`.
 */
export function readPrivateText(
  path: string,
  what: string,
  fail: (message: string) => Error,
): string | null {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw fail(`the ${what} at ${path} cannot be read`);
  }
  try {
    let info;
    try {
      info = fstatSync(fd);
    } catch {
      throw fail(`the ${what} at ${path} cannot be read`);
    }
    if (!info.isFile()) throw fail(`the ${what} at ${path} cannot be read`);
    const problem = privacyProblem(what, path, info.uid, info.mode);
    if (problem !== null) throw fail(problem);
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(fd));
    } catch {
      throw fail(`the ${what} at ${path} cannot be read`);
    }
  } finally {
    closeSync(fd);
  }
}
