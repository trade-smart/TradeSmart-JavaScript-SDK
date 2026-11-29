// Vitest globalSetup: build `dist/` once, before any worker starts.
//
// Several tests run the built package (the CommonJS example, the live-order driver's build path).
// They used to skip when `dist/` was missing, or one file rebuilt it in a hook while parallel
// workers imported it half-written, which timed out or failed depending on worker order. One build
// here, before the workers, makes `dist/` complete and current for every file; a failed build
// fails the whole run.
//
// Several suites may share one bind mount (the dev, node22 and node24 services run in parallel)
// and read `dist/` while another suite builds. So the compiler writes into a fresh folder next to
// `dist/`, and only the files that differ are then moved into `dist/`, each by one rename: a
// reader never sees a half-written file, and a build identical to `dist/` (the usual case when
// suites run together) does not touch it at all. Renaming the whole folder is not an option: on a
// Windows bind mount it fails while another suite has a file of it open.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..", "..");

/** The compiler's own output (diagnostics go to stdout), else the error's message. */
function diagnostics(error: unknown): string {
  const out = (error as { stdout?: unknown; stderr?: unknown } | null) ?? {};
  const text = [out.stdout, out.stderr]
    .map((part) =>
      typeof part === "string" ? part : Buffer.isBuffer(part) ? part.toString("utf8") : "",
    )
    .join("")
    .trim();
  if (text !== "") return text;
  return error instanceof Error ? error.message : String(error);
}

/** `tsc -p tsconfig.build.json` into `outDir`. */
function tscInto(root: string): (outDir: string) => void {
  return (outDir) => {
    execFileSync(
      process.execPath,
      [
        path.join(root, "node_modules", "typescript", "bin", "tsc"),
        "-p",
        "tsconfig.build.json",
        "--outDir",
        outDir,
      ],
      { cwd: root, stdio: "pipe" },
    );
  };
}

/** Every file below `dir`, as paths relative to it. */
function filesBelow(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)));
}

function sameContent(a: string, b: string): boolean {
  return existsSync(b) && readFileSync(a).equals(readFileSync(b));
}

/**
 * Compile into `dist.tmp-<pid>-<random>`, then bring `<root>/dist` to the same files: each file
 * that differs is renamed into place, a file the build no longer emits is removed. On a failed
 * compile `dist/` is left as it was and the thrown error carries the compiler's diagnostics.
 */
export function buildDist(root: string, compile: (outDir: string) => void = tscInto(root)): void {
  const dist = path.join(root, "dist");
  // Containers sharing the mount may reuse process ids: a random part keeps the names apart.
  const fresh = path.join(
    root,
    `dist.tmp-${String(process.pid)}-${randomBytes(4).toString("hex")}`,
  );
  mkdirSync(fresh);
  try {
    try {
      compile(fresh);
    } catch (error) {
      throw new Error(`building dist/ failed:\n${diagnostics(error)}`, { cause: error });
    }
    const built = filesBelow(fresh);
    for (const file of built) {
      const target = path.join(dist, file);
      if (sameContent(path.join(fresh, file), target)) continue;
      mkdirSync(path.dirname(target), { recursive: true });
      renameSync(path.join(fresh, file), target);
    }
    const keep = new Set(built);
    for (const file of filesBelow(dist)) {
      if (!keep.has(file)) rmSync(path.join(dist, file), { force: true });
    }
  } finally {
    rmSync(fresh, { recursive: true, force: true });
  }
}

export default function setup(): void {
  buildDist(ROOT);
}
