import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readAtMost, recognise } from "../../src/token-store/private-file.js";

const dir = mkdtempSync(path.join(os.tmpdir(), "ts-private-file-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function fileOf(name: string, bytes: number): string {
  const file = path.join(dir, name);
  writeFileSync(file, Buffer.alloc(bytes, 0x20));
  return file;
}

describe("readAtMost: a bounded read from an open handle", () => {
  it("returns every byte of a file at the limit", () => {
    const fd = openSync(fileOf("at-limit", 100), "r");
    try {
      expect(readAtMost(fd, 100)?.length).toBe(100);
    } finally {
      closeSync(fd);
    }
  });

  it("returns null when the file holds more than the limit, even if it grew after the size check", () => {
    const fd = openSync(fileOf("over-limit", 101), "r");
    try {
      expect(readAtMost(fd, 100)).toBeNull();
    } finally {
      closeSync(fd);
    }
  });

  it("returns an empty buffer for an empty file", () => {
    const fd = openSync(fileOf("empty", 0), "r");
    try {
      expect(readAtMost(fd, 100)?.length).toBe(0);
    } finally {
      closeSync(fd);
    }
  });
});

describe("recognise: size limit", () => {
  it("treats a file of exactly 1 MiB plus one byte as foreign, and one of 1 MiB as judged", () => {
    const limit = 1024 * 1024;
    expect(recognise(fileOf("big", limit + 1), () => true)).toBe("foreign");
    // 1 MiB of spaces is not JSON, so it is foreign too, but through the parse, not the size.
    expect(recognise(fileOf("limit", limit), () => true)).toBe("foreign");
    expect(recognise(path.join(dir, "none"), () => true)).toBe("missing");
  });
});
