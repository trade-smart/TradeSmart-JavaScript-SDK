// Paths of files the tests read, valid in the monorepo and in the exported JavaScript repository.
// The files of `repo-root/` (the JavaScript repository's README, CONTRIBUTING, SECURITY, ...) live in
// that folder in the monorepo; the public export places them at the repository root and leaves the
// folder out. The path is resolved, never checked: a file missing in both places still fails the
// read that follows, so no test silently skips.
import { existsSync } from "node:fs";
import path from "node:path";

/** The SDK folder (`sdk-javascript/`). */
export const SDK_DIR = path.resolve(import.meta.dirname, "..", "..");

const REPO_ROOT = "repo-root/";

/**
 * Absolute path of `rel`, a path relative to the SDK folder. A `repo-root/<file>` path names
 * `<sdkDir>/repo-root/<file>` while that folder exists (the monorepo), else `<sdkDir>/../<file>`
 * (the exported repository's root).
 */
export function sdkFile(rel: string, sdkDir: string = SDK_DIR): string {
  if (!rel.startsWith(REPO_ROOT)) return path.join(sdkDir, rel);
  const folder = path.join(sdkDir, "repo-root");
  const inner = rel.slice(REPO_ROOT.length);
  return existsSync(folder) ? path.join(folder, inner) : path.join(sdkDir, "..", inner);
}
