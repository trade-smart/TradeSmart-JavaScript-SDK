// Trojan Source guard: no literal bidi control character (U+202A-U+202E, U+2066-U+2069) in the
// source or the tests; code that needs one writes it as an escape.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const BIDI = new RegExp("[\u202A-\u202E\u2066-\u2069]");

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}

describe("source hygiene", () => {
  it.each(["src", "tests"])("%s/ holds no literal bidi control character", (dir) => {
    const files = walk(join(ROOT, dir));
    expect(files.length).toBeGreaterThan(0);
    const offenders = files.filter((file) => BIDI.test(readFileSync(file, "utf8")));
    expect(offenders).toEqual([]);
  });

  it("the scan finds a literal bidi character", () => {
    expect(BIDI.test("a\u202Eb")).toBe(true);
    expect(BIDI.test("a\u2069b")).toBe(true);
    expect(BIDI.test("a\u2065b\u202Fc")).toBe(false);
  });
});
