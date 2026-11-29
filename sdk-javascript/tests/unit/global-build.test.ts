// The test run's one build of dist/ (tests/setup/global-build.ts): it compiles into a fresh
// folder next to dist/ and then moves the differing files in one rename each, so a reader
// (another suite on the same bind mount) never sees a half-written file; a failed compile leaves
// dist/ as it was and shows the compiler's diagnostics.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildDist } from "../setup/global-build.js";

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop() ?? "", { recursive: true, force: true });
});

function root(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "tradesmart-build-"));
  roots.push(dir);
  mkdirSync(path.join(dir, "dist"));
  writeFileSync(path.join(dir, "dist", "stale.js"), "old");
  return dir;
}

describe("buildDist", () => {
  it("compiles into a folder other than dist/, then gives dist/ exactly the new files", () => {
    const dir = root();
    let seenDuringCompile: string[] = [];
    buildDist(dir, (outDir) => {
      expect(path.resolve(outDir)).not.toBe(path.join(dir, "dist"));
      expect(path.dirname(path.resolve(outDir))).toBe(dir); // same folder: a rename, not a copy
      seenDuringCompile = readdirSync(path.join(dir, "dist"));
      mkdirSync(path.join(outDir, "cli"));
      writeFileSync(path.join(outDir, "index.js"), "new");
      writeFileSync(path.join(outDir, "cli", "main.js"), "cli");
    });
    expect(seenDuringCompile).toEqual(["stale.js"]); // dist/ untouched while compiling
    expect(readFileSync(path.join(dir, "dist", "index.js"), "utf8")).toBe("new");
    expect(readFileSync(path.join(dir, "dist", "cli", "main.js"), "utf8")).toBe("cli");
    expect(existsSync(path.join(dir, "dist", "stale.js"))).toBe(false);
    expect(readdirSync(dir)).toEqual(["dist"]); // no temporary folder left behind
  });

  it("leaves a file with the same content untouched (a concurrent identical build writes nothing)", () => {
    const dir = root();
    const same = path.join(dir, "dist", "same.js");
    writeFileSync(same, "same");
    const past = new Date("2026-01-01T00:00:00Z");
    utimesSync(same, past, past);
    buildDist(dir, (outDir) => {
      writeFileSync(path.join(outDir, "same.js"), "same");
    });
    expect(statSync(same).mtimeMs).toBe(past.getTime());
  });

  it("works when there is no dist/ yet", () => {
    const dir = root();
    rmSync(path.join(dir, "dist"), { recursive: true });
    buildDist(dir, (outDir) => {
      writeFileSync(path.join(outDir, "index.js"), "new");
    });
    expect(readdirSync(path.join(dir, "dist"))).toEqual(["index.js"]);
  });

  it("a failed compile keeps dist/, removes the temporary folder and shows the diagnostics", () => {
    const dir = root();
    const failing = (outDir: string): void => {
      writeFileSync(path.join(outDir, "half.js"), "half");
      throw Object.assign(new Error("Command failed: tsc"), {
        stdout: Buffer.from("src/x.ts(1,7): error TS2322: Type 'string' is not assignable.\n"),
        stderr: Buffer.from(""),
      });
    };
    expect(() => {
      buildDist(dir, failing);
    }).toThrow(/error TS2322: Type 'string' is not assignable/);
    expect(readdirSync(path.join(dir, "dist"))).toEqual(["stale.js"]);
    expect(readdirSync(dir)).toEqual(["dist"]);
  });
});
